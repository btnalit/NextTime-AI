import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BlastRadius, Operation, OperationMode } from '@nexttime/shared';
import { z } from 'zod';
import {
  BindingKindMismatchError,
  OperationRefusedError,
  TransportInvokeError,
  TransportOutcomeUnknownError,
  TransportTimeoutError,
} from '../errors.js';
import { execFailureOf } from './exec-failure.js';
import { DEFAULT_EXEC_TIMEOUT_MS, runWithExecTimeout } from './exec-timeout.js';
import type { Transport, TransportInvokeContext, TransportInvokeResult } from './types.js';
import { boundUntrustedText } from './untrusted-text.js';

/**
 * `ssh` transport (design doc §7.5): a command template or a command-pattern policy-table match,
 * for systems whose only interface is an interactive CLI over ssh. **Command policy table**: an
 * ordered list of regex patterns → `{mode, blast_radius, auto_approvable}`; no match → I17's
 * "unclassified" default (`require_approval` semantics: `mode: execute, blast_radius: medium,
 * auto_approvable: false`, flagged `unclassified: true`).
 *
 * Execution: `execFile('ssh', [...connectionArgs, command])` — never a local shell (`exec`), so
 * there is no local shell-injection surface. The remote command is still, unavoidably, a single
 * string handed to the remote host's own shell (that is how `ssh user@host "cmd"` works — a
 * device with only a CLI has no argv-array remote-exec mode); the policy table above, not local
 * escaping, is what governs which commands may run. `ssh2` (a native-binding npm dependency) was
 * considered and rejected: `pnpm-workspace.yaml` already declines `ssh2`'s native build scripts as
 * an unused transitive dependency of `worker-supervisor`'s dockerode — adding it back as a direct,
 * *built* dependency here would reintroduce exactly what that file's own comment declined. Shelling
 * out to the system `ssh` binary (already present in any image that needs to reach ssh-only
 * devices) has no such native-build cost and is simpler to test (inject a fake `execFileImpl`).
 */

export interface SshTarget {
  readonly host: string;
  readonly port?: number;
  readonly user: string;
  /** Path to a private key file, passed as `-i`. Omit to use the ssh client's own default
   *  identity/agent resolution. */
  readonly identityFile?: string;
  /** `-o StrictHostKeyChecking=…`: `yes` (pinned key required), `accept-new` (pin on first
   *  contact), `no` (test fixtures only). Omit → OpenSSH default, which under BatchMode refuses an
   *  unknown host (S2.12 host run: every fixture command failed with "Host key verification
   *  failed" until this existed). */
  readonly strictHostKeyChecking?: 'yes' | 'accept-new' | 'no';
  /** `-o UserKnownHostsFile=…` — where the pinned key(s) live (under the gate's data dir). */
  readonly knownHostsFile?: string;
}

export interface SshPolicyRule {
  /** Regex source, searched for — not held at both ends like an Operation's `command_pattern`
   *  (legacy 195): write `^` yourself; `^rm -rf\b` is meant to classify `rm -rf /data` too. It is
   *  searched for in the whole line and, on its own, in each part of the line between command
   *  boundaries (`commandSegments`, legacy 148), where `^` is the part's start. A rule that lets a
   *  command through (`letsThrough`) lets a part through only when it matches at the part's start
   *  (`classifyCommand`). */
  readonly pattern: string;
  readonly mode: OperationMode;
  readonly blastRadius: BlastRadius;
  readonly autoApprovable: boolean;
}

/** Legacy 1185: a policy file as written by a person, checked before the gate starts. A rule whose
 *  mode or blast radius is not one of the known words would compare as neither higher nor lower
 *  than any other and hold nothing back; a pattern that does not compile would fail every call. */
export const SshPolicyTableSchema = z.array(
  z.object({
    pattern: z
      .string()
      .min(1)
      .superRefine((pattern, ctx) => {
        try {
          new RegExp(pattern);
        } catch {
          ctx.addIssue({ code: 'custom', message: 'not a valid regular expression' });
        }
      }),
    mode: z.enum(['observe', 'execute']),
    blastRadius: z.enum(['low', 'medium', 'high']),
    // Left out reads as it always has: not auto-approvable.
    autoApprovable: z.boolean().default(false),
  }),
);

export interface SshClassification {
  readonly mode: OperationMode;
  readonly blastRadius: BlastRadius;
  readonly autoApprovable: boolean;
  /** `true` when no policy rule matched — I17's default applies. */
  readonly unclassified: boolean;
}

const BLAST_RADIUS_RANK: Record<BlastRadius, number> = { low: 0, medium: 1, high: 2 };
const MODE_RANK: Record<OperationMode, number> = { observe: 0, execute: 1 };

const UNCLASSIFIED_DEFAULT: SshClassification = {
  mode: 'execute',
  blastRadius: 'medium',
  autoApprovable: false,
  unclassified: true,
};

/**
 * Where a remote shell or device CLI can start another command, hand one command's output to
 * another, or send it to or read it from a file (legacy 148): `;`, `&` (`&&`, a background job),
 * `|` (`||`, a pipe — also a Junos `| save`), a backtick or `(` `)` (`$(…)`, a subshell), `{` `}`
 * (a group, a RouterOS `do={…}`), `[` `]` (a RouterOS `[…]` substitution), `<` `>` (redirection),
 * and a line break — `\r`, `\n`, and the ones no shell we know reads as one but a device CLI
 * might: a vertical tab, a form feed, U+0085, U+2028, U+2029. Quotes and backslashes are not read: the gate does not know the remote's
 * quoting rules, and a quote it read differently from the remote would hide a second command, so a
 * quoted or escaped boundary cuts too — the safe side, since every part must then be classified.
 * A `command_template` param value never holds one: the gate refuses it before the line is built
 * (`assertTemplateValue`, legacy 1006).
 */
const COMMAND_BOUNDARY = /[;&|`(){}[\]<>\r\n\v\f\u0085\u2028\u2029]/;

/** The parts of `command` between command boundaries (`COMMAND_BOUNDARY`), each trimmed, empty
 *  ones dropped. */
export function commandSegments(command: string): string[] {
  return command
    .split(COMMAND_BOUNDARY)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Whether `rule` classifies a command looser than I17's default in some field — observe, a
 *  lower blast radius, or auto-approvable: a rule that lets a command through. */
function letsThrough(rule: SshPolicyRule): boolean {
  return (
    MODE_RANK[rule.mode] < MODE_RANK[UNCLASSIFIED_DEFAULT.mode] ||
    BLAST_RADIUS_RANK[rule.blastRadius] < BLAST_RADIUS_RANK[UNCLASSIFIED_DEFAULT.blastRadius] ||
    (rule.autoApprovable && !UNCLASSIFIED_DEFAULT.autoApprovable)
  );
}

/** The first rule of `policyTable` that matches `text` (in order), or I17's default. A rule is
 *  searched for anywhere in `text`; with `holdAtStart`, a rule that lets a command through
 *  (`letsThrough`) matches only at the start of `text` (the sticky flag, from index 0). */
function firstMatch(
  text: string,
  policyTable: readonly SshPolicyRule[],
  holdAtStart = false,
): SshClassification {
  for (const rule of policyTable) {
    const flags = holdAtStart && letsThrough(rule) ? 'y' : '';
    if (new RegExp(rule.pattern, flags).test(text)) {
      return {
        mode: rule.mode,
        blastRadius: rule.blastRadius,
        autoApprovable: rule.autoApprovable,
        unclassified: false,
      };
    }
  }
  return UNCLASSIFIED_DEFAULT;
}

/** The stricter of two classifications in every field: the more acting mode, the larger blast
 *  radius, auto-approvable only if both are, unclassified if either is. */
function stricter(a: SshClassification, b: SshClassification): SshClassification {
  return {
    mode: MODE_RANK[a.mode] >= MODE_RANK[b.mode] ? a.mode : b.mode,
    blastRadius:
      BLAST_RADIUS_RANK[a.blastRadius] >= BLAST_RADIUS_RANK[b.blastRadius]
        ? a.blastRadius
        : b.blastRadius,
    autoApprovable: a.autoApprovable && b.autoApprovable,
    unclassified: a.unclassified || b.unclassified,
  };
}

/**
 * Classifies `command` against `policyTable`; I17's default when nothing matches. Pure — no IO,
 * unit-testable without a real ssh connection.
 *
 * The whole line is classified as before (first match wins, in order). Each of its parts between
 * command boundaries (`commandSegments`, legacy 148) is classified twice: with every rule searched
 * for in it, and with a rule that lets a command through (`letsThrough`) held at the part's start
 * (a rule that holds a command back is still searched for). The result is the stricter of all of
 * them in every field.
 *
 * - A rule that lets a command through lets the line through only when it lets every part through
 *   from the part's start: `uptime` no longer classifies `reboot; uptime`, nor `reboot #uptime`
 *   or `rm -rf /srv/uptime` (the rule's word in a comment, an argument or a path), nor `^show\b`
 *   `show x; reboot`.
 * - A rule that holds a command back holds back at least as much as before — the whole line's own
 *   classification is one of those taken — and also finds its command behind a boundary:
 *   `^rm -rf\b` now classifies `cd /; rm -rf x`. The searched pass keeps a rule that both lets
 *   through and holds back (`reboot` → execute, high, auto-approvable) holding back wherever it is
 *   found in a part.
 *
 * No line classifies looser than it did.
 */
export function classifyCommand(
  command: string,
  policyTable: readonly SshPolicyRule[],
): SshClassification {
  return commandSegments(command).reduce(
    (classification, segment) =>
      stricter(
        classification,
        stricter(firstMatch(segment, policyTable), firstMatch(segment, policyTable, true)),
      ),
    firstMatch(command, policyTable),
  );
}

/** `options.signal` aborts when the transport's exec timeout passes — an impl kills the child. A
 *  rejection carries what `execFile` puts on its error (`code`, `signal`, `stderr`) and — from the
 *  default impl — `sshClientLog`: what the ssh client itself logged (`-E`), kept apart from the
 *  remote command's stderr (legacy 287, `sshFailureOutcomeUnknown`). */
export type SshExecFn = (
  target: SshTarget,
  command: string,
  options: { readonly signal: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsync = promisify(execFile);

/** Exported for tests — the exact argv handed to `ssh` (never a shell). R-51: `-n` gives the
 *  remote command an empty stdin (a command that reads stdin gets EOF instead of hanging), and
 *  `ConnectTimeout` / `ServerAliveInterval` bound an unreachable or silently dead peer well inside
 *  the transport's exec timeout. */
export function sshConnectionArgs(
  target: SshTarget,
  options: { readonly clientLogFile?: string } = {},
): string[] {
  const args: string[] = ['-n'];
  if (target.identityFile) args.push('-i', target.identityFile);
  if (target.port) args.push('-p', String(target.port));
  if (target.strictHostKeyChecking) {
    args.push('-o', `StrictHostKeyChecking=${target.strictHostKeyChecking}`);
  }
  if (target.knownHostsFile) args.push('-o', `UserKnownHostsFile=${target.knownHostsFile}`);
  args.push('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15');
  // Legacy 287: `-E` sends the ssh client's own messages to this file instead of stderr — "Permission
  // denied", "Host key verification failed", "connect to host … refused" — so they can never be
  // confused with the remote command's stderr, which stays on stderr.
  if (options.clientLogFile !== undefined) args.push('-E', options.clientLogFile);
  args.push(`${target.user}@${target.host}`);
  return args;
}

const defaultSshExec: SshExecFn = async (target, command, { signal }) => {
  // Legacy 287: a private file for the ssh client's own log (`-E`), read back on failure and
  // removed either way. Without a writable temp dir the command still runs, with no client log —
  // every exit 255 then reads as "outcome unknown" (`sshFailureOutcomeUnknown`), the safe side.
  const logDir = await mkdtemp(join(tmpdir(), 'nt-ssh-')).catch(() => undefined);
  const clientLogFile = logDir !== undefined ? join(logDir, 'client.log') : undefined;
  try {
    // `--` ends option parsing: OpenSSH keeps parsing options after the destination, so a command
    // beginning with `-o` (e.g. `-oProxyCommand=…`) would otherwise be consumed as a *client*
    // option and run locally inside the gate with its identity file (review lane 5, P0-1).
    const args = [...sshConnectionArgs(target, { clientLogFile }), '--', command];
    const pending = execFileAsync('ssh', args, {
      maxBuffer: 10 * 1024 * 1024,
      signal,
      killSignal: 'SIGKILL',
    });
    pending.child.stdin?.end();
    try {
      const { stdout, stderr } = await pending;
      return { stdout, stderr };
    } catch (err) {
      if (clientLogFile !== undefined && err !== null && typeof err === 'object') {
        const sshClientLog = await readFile(clientLogFile, 'utf8').catch(() => undefined);
        if (sshClientLog !== undefined) Object.assign(err, { sshClientLog });
      }
      throw err;
    }
  } finally {
    if (logDir !== undefined) await rm(logDir, { recursive: true, force: true }).catch(() => {});
  }
};

/** `execFile` rejections carry the child's stderr and exit code — the only place ssh explains
 *  itself ("Host key verification failed.", "Permission denied (publickey)", "UNPROTECTED PRIVATE
 *  KEY FILE"). Folded into the error message so an ActionRequest's failure reason is diagnosable.
 *  `stderr` is target-controlled and, per `execFileAsync`'s own `maxBuffer: 10 * 1024 * 1024`, can
 *  be up to 10MB — `boundUntrustedText` (review lane 5, P3 batch) bounds it to 2KB and marks it
 *  untrusted before it becomes part of a failure reason / audit trail.
 *
 *  Never `err.message` of a command that ran (`execFile`'s carries `cmd`): Node's is `Command
 *  failed: ssh -n -i <identity file> -p <port> … <user>@<host> -- <rendered command>` — the gate's
 *  key path and target, and every param the template put in the command (`mysql -p{password}`),
 *  which then lands in the ActionRequest's failure reason, its audit row and the agent's result.
 *  A command that exits non-zero with no stderr (`grep` with no match) said nothing else. */
function describeExecFailure(err: unknown): string {
  if (!(err instanceof Error)) return 'the command failed';
  const withIo = err as Error & {
    stderr?: unknown;
    code?: unknown;
    signal?: unknown;
    cmd?: unknown;
    sshClientLog?: unknown;
  };
  const stderr = typeof withIo.stderr === 'string' ? withIo.stderr.trim() : '';
  const code = withIo.code !== undefined ? ` (exit ${String(withIo.code)})` : '';
  const signal = typeof withIo.signal === 'string' ? ` (signal ${withIo.signal})` : '';
  // Legacy 287: the ssh client's own last word (`-E`) — once on stderr, now in its own log.
  const clientLine =
    typeof withIo.sshClientLog === 'string' ? sshFailureLine(withIo.sshClientLog) : undefined;
  const client =
    clientLine !== undefined ? `ssh client: ${boundUntrustedText(clientLine, 512)}` : '';
  if (stderr && client) return `${client}; ${boundUntrustedText(stderr)}${code}${signal}`;
  if (client) return `${client}${code}${signal}`;
  if (stderr) return `${boundUntrustedText(stderr)}${code}${signal}`;
  if (withIo.cmd !== undefined || typeof withIo.code === 'number' || signal !== '') {
    return `the command failed with no output on stderr${code}${signal}`;
  }
  return `${err.message}${code}`;
}

/**
 * Legacy 287: OpenSSH exits 255 when ssh itself fails — before the session started (the host did
 * not resolve or refused the connection, its key did not verify, authentication failed: nothing
 * ran), or during it (the connection dropped while the command was running — a RouterOS address
 * change that cuts its own session, a reboot, a dead peer `ServerAliveInterval` gave up on: it may
 * have run). These are the ssh client's own messages for the first kind, matched whole against
 * its own log (`-E`, `sshClientLog`) — never against stderr, where the remote command writes
 * whatever it likes (review of #586: `Error: Permission denied (os error 13)` from the command
 * itself once read as "never started"). A session that dropped mid-command logs nothing there
 * ("Connection to … closed by remote host." goes to stderr), so it reads as the second kind.
 */
const SSH_SESSION_NEVER_STARTED: readonly RegExp[] = [
  /^ssh: Could not resolve hostname \S+: .+$/,
  /^ssh: connect to host \S+ port \d+: .+$/,
  /^Host key verification failed\.$/,
  /^\S+@\S+: Permission denied \((?:[\w-]+,)*[\w-]+\)\.$/,
  /^kex_exchange_identification: .+$/,
  /^banner exchange: .+$/,
  /^Connection timed out during banner exchange$/,
  /^Unable to negotiate with \S+ port \d+: .+$/,
  /^Bad owner or permissions on .+$/,
];

/** The generic line OpenSSH adds after the specific one ("kex_exchange_identification: read:
 *  Connection reset by peer" then "Connection reset by … port 22"). On its own it says nothing
 *  about when the connection broke — the same words end a session that dropped mid-command. */
const SSH_GENERIC_LAST_LINE =
  /^(?:Connection (?:closed|reset) by \S+ port \d+|Connection to \S+ port \d+ timed out)$/;

const SSH_CLIENT_FAILURE_EXIT = 255;

/** ssh's own last word in its log: its last line, or the one before a generic trailer. */
function sshFailureLine(log: string): string | undefined {
  const lines = log
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines.pop();
  return last !== undefined && SSH_GENERIC_LAST_LINE.test(last) ? lines.pop() : last;
}

/**
 * Whether a failed `ssh` run's outcome is unknown — it may have run its command and gave no
 * answer (legacy 287; review of #586, #501 P2-2):
 *   - an exit status other than 255 is the remote command's own answer: no;
 *   - ssh itself could not be spawned: no, nothing ran;
 *   - 255 with a never-started message as ssh's own last word in its log
 *     (`SSH_SESSION_NEVER_STARTED`): no. Any other 255 — a dropped session, a remote command
 *     that itself exits 255, or no client log to read: yes;
 *   - killed by a signal, stopped past the output limit, anything else: yes.
 */
export function sshFailureOutcomeUnknown(err: unknown): boolean {
  const failure = execFailureOf(err);
  if (failure.kind === 'not_started') return false;
  if (failure.kind === 'stopped') return true;
  if (failure.exitCode !== SSH_CLIENT_FAILURE_EXIT) return false;
  const log = (err as { sshClientLog?: unknown }).sshClientLog;
  if (typeof log !== 'string') return true;
  const line = sshFailureLine(log);
  return line === undefined || !SSH_SESSION_NEVER_STARTED.some((pattern) => pattern.test(line));
}

export interface SshTransportOptions {
  readonly target: SshTarget;
  readonly policyTable: readonly SshPolicyRule[];
  /** Injectable for tests — defaults to a real `execFile('ssh', ...)` call. */
  readonly execImpl?: SshExecFn;
  /** R-51: a command still running after this long is killed and the call fails with
   *  `TransportTimeoutError` (default `DEFAULT_EXEC_TIMEOUT_MS`, below the kernel's apply budget). */
  readonly execTimeoutMs?: number;
}

/** Resolves the literal command to run: a `command_template` is rendered word by word like the
 *  `cli` transport (`renderCommandTemplate`); a `command_pattern` binding takes the literal command
 *  from `params.command`, and requires the whole of it to match that Operation's own declared
 *  pattern (defense in depth: a caller cannot invoke a loosely-classified Operation with an
 *  unrelated command string, nor append one — legacy 195). */
const SHELL_SAFE_WORD = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** One shell word: a value made only of shell-inert characters is passed through unchanged (so
 *  `command_pattern`s written for plain values keep matching); anything else is POSIX
 *  single-quoted (`'` → `'\''`), which is inert under sh/bash/dash/busybox. */
export function shellQuote(value: string): string {
  if (SHELL_SAFE_WORD.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A refusal (R-51): thrown before anything runs on the target, so it takes the
 *  `OperationRefusedError` path — 403 `operation_refused`, and `apply` frees its idempotency key —
 *  instead of an opaque 500 that pinned the key. */
export class SshCommandRejectedError extends OperationRefusedError {
  constructor(reason: string) {
    super(`ssh transport: command rejected — ${reason}`);
    this.name = 'SshCommandRejectedError';
  }
}

const QUOTE_OR_BACKSLASH = /['"\\]/;

/** A C0 control character other than a tab (whitespace, refused as such), or DEL. */
function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

/**
 * Legacy 1006: a `command_template` param value may hold no command boundary (`COMMAND_BOUNDARY`),
 * no quote or backslash, no other control character and no whitespace, on any Operation whatever
 * its mode. `shellQuote` makes a value one word for a POSIX shell, but a device CLI such as
 * RouterOS does not read single quotes: there `'a; reboot'` is two commands, and `'x disabled=yes'`
 * is two words of one command — an argument the template never had. 148 classifies a second
 * command, but a part no rule matches is unclassified — execute, medium — which a medium execute
 * Operation declares, and once someone has said "always allow" for it the policy engine lets it run
 * with no person looking. The gate does not know the remote's quoting rules, so it refuses the
 * value instead: what is left is one word on any remote we know, which can start no other command,
 * add no word, hand output nowhere and open or close no quote. One word can still be read as a
 * named argument or a list (`count=100000`, `a,b` on RouterOS): a positional param is narrowed in
 * `params_schema` (`pattern`, `enum`), which the gate does not guess at. A value that needs
 * spaces goes through a `command_pattern` binding, whose pattern the operator writes to allow them
 * (coordinator's decision on 1006, 2026-12-18). The refusal names the param, never the value (a
 * template may take a password).
 */
function assertTemplateValue(operationName: string, name: string, text: string): void {
  const held = COMMAND_BOUNDARY.test(text)
    ? 'a command boundary (; & | ` ( ) { } [ ] < > or a line break)'
    : QUOTE_OR_BACKSLASH.test(text)
      ? 'a quote or a backslash'
      : hasControlCharacter(text)
        ? 'a control character'
        : /\s/.test(text)
          ? 'whitespace'
          : undefined;
  if (held !== undefined) {
    throw new SshCommandRejectedError(
      `param "${name}" of operation "${operationName}" holds ${held}, which a command_template value may not: a remote that does not read single quotes would read it as part of the command line — an Operation whose values need such characters takes a command_pattern binding that allows them`,
    );
  }
}

/** A `{name}`: no brace inside it, so a run of `{` with no `}` is read once, not once from each
 *  `{` (a polynomial read, CodeQL `js/polynomial-redos`). */
const TEMPLATE_PLACEHOLDER = /\{([^{}]+)\}/g;

/** A quote or a backslash in a template word that holds a placeholder: the operator quoting or
 *  escaping the value themself (`"{a}"`, `''{a}`, `\{a}`). */
const QUOTED_PLACEHOLDER_WORD = /['"\\]/;

/**
 * Renders one whitespace-separated word of a `command_template`: each `{name}` becomes its param's
 * value, checked (`assertTemplateValue`) and quoted (`shellQuote`, for the characters a POSIX shell
 * would still expand: `$`, `*`, `~` and the like) — one shell word per param.
 * A word that does not start with `-` in the template may not start with `-` once filled in (legacy
 * 1006, external review X5, the rule `cli.ts` has): the remote program would read the value as an
 * option, not as the value the template meant. A word the operator began with `-`
 * (`--name={container}`) is the operator's own option, so a value glued onto it is exempt.
 */
function renderTemplateWord(
  operationName: string,
  word: string,
  bag: Record<string, unknown>,
): string {
  const placeholders = [...word.matchAll(TEMPLATE_PLACEHOLDER)];
  if (placeholders.length > 0 && QUOTED_PLACEHOLDER_WORD.test(word)) {
    // The gate quotes each value itself; a quote the operator put around it would undo that —
    // inside `"…"` a POSIX shell expands the value's `$NAME`, and the `-` check below would read
    // `"-la"` where the remote reads the option `-la` (credentials seat on #1813).
    throw new SshCommandRejectedError(
      `the command_template word "${word}" of operation "${operationName}" quotes or escapes a placeholder itself: the gate quotes each value — write the placeholder bare`,
    );
  }
  let rendered = '';
  let unquoted = '';
  let last = 0;
  for (const match of placeholders) {
    const at = match.index ?? 0;
    const name = match[1] ?? '';
    const value = bag[name];
    if (value === undefined) {
      // Before the target is touched (legacy 310): a plain failure, not an unclassified one.
      throw new TransportInvokeError(
        `ssh transport: missing param "${name}" for operation "${operationName}"`,
      );
    }
    const text = String(value);
    assertTemplateValue(operationName, name, text);
    rendered += word.slice(last, at) + shellQuote(text);
    unquoted += word.slice(last, at) + text;
    last = at + match[0].length;
  }
  unquoted += word.slice(last);
  if (!word.startsWith('-') && unquoted.startsWith('-')) {
    throw new SshCommandRejectedError(
      `the command_template word "${word}" of operation "${operationName}" would start with "-" with these params: the remote program would read it as an option — put the option's own name before the placeholder in the template (--flag={name}) if an option is meant`,
    );
  }
  return rendered + word.slice(last);
}

/** Renders a `command_template` word by word (`renderTemplateWord`), keeping the whitespace
 *  between the words as the operator wrote it. Like `cli.ts`, a placeholder lies within one word:
 *  `{a b}` is two words of literal text, not a placeholder. */
function renderCommandTemplate(
  operationName: string,
  template: string,
  bag: Record<string, unknown>,
): string {
  return template
    .split(/(\s+)/)
    .map((word) => (word.trim() === '' ? word : renderTemplateWord(operationName, word, bag)))
    .join('');
}

/** A command line is refused when it starts with `-` (would be read as an ssh option — belt to
 *  the `--` braces in defaultSshExec) or spans lines (a second command, sent as one). Everything
 *  else is the operator's declared contract: the Operation's `command_pattern` must match the
 *  whole line, and the gate's policy table classifies the line and each part of it
 *  (`classifyCommand`). */
export function assertCommandShape(command: string): void {
  if (/^\s*-/.test(command)) {
    throw new SshCommandRejectedError('command must not start with "-"');
  }
  if (/[\r\n]/.test(command)) {
    throw new SshCommandRejectedError('command must be a single line');
  }
}

/**
 * Live policy enforcement (review lane 5, P0-3): the classification used to be computed and then
 * dropped, so an Operation published as `observe` with a loose `command_pattern` let
 * `/gate/observe` — no ActionRequest, no approval — run anything. An observe-class Operation may
 * only run a command the policy table classifies as observe, and no Operation may run a command
 * whose classified blast radius exceeds what the Operation declared (the kernel's policy decision
 * was made on the declared value).
 */
export function assertClassificationAllowed(
  operation: Operation,
  classification: SshClassification,
): void {
  if (
    operation.mode === 'observe' &&
    (classification.unclassified || classification.mode !== 'observe')
  ) {
    const actual = classification.unclassified ? 'unclassified' : classification.mode;
    throw new SshCommandRejectedError(
      `operation "${operation.name}" is observe-class but the command classifies as ${actual}`,
    );
  }
  if (BLAST_RADIUS_RANK[classification.blastRadius] > BLAST_RADIUS_RANK[operation.blast_radius]) {
    throw new SshCommandRejectedError(
      `command classifies as blast radius "${classification.blastRadius}", above the operation's declared "${operation.blast_radius}"`,
    );
  }
}

/**
 * Legacy 1185: whether the policy table refuses `operation` whatever its params are, so that a gate
 * whose policy was never written, or misses an Operation, says so instead of reading as healthy and
 * refusing every call. Only what is certain: a command without placeholders is classified as a call
 * would be; for any other the table is asked whether it holds a rule that could let the Operation
 * run at all — a rule that is there but does not match a given value shows in that call's refusal.
 */
function policyAlwaysRefuses(operation: Operation, policyTable: readonly SshPolicyRule[]): boolean {
  if (operation.binding.kind !== 'ssh') return false;
  const template = operation.binding.command_template;
  if (template !== undefined && template.trim() !== '' && !/\{[^{}]+\}/.test(template)) {
    try {
      assertCommandShape(template);
      assertClassificationAllowed(operation, classifyCommand(template, policyTable));
      return false;
    } catch (err) {
      if (err instanceof SshCommandRejectedError) return true;
      throw err;
    }
  }
  const declared = BLAST_RADIUS_RANK[operation.blast_radius];
  const withinDeclared = policyTable.filter(
    (rule) => BLAST_RADIUS_RANK[rule.blastRadius] <= declared,
  );
  if (operation.mode === 'observe') return !withinDeclared.some((rule) => rule.mode === 'observe');
  return (
    BLAST_RADIUS_RANK[UNCLASSIFIED_DEFAULT.blastRadius] > declared && withinDeclared.length === 0
  );
}

/** An Operation's `command_pattern` as a RegExp that must match the **whole** command (legacy 195):
 *  the command goes to the remote shell as one line, so a pattern found anywhere in it — `^show\b`
 *  in `show x; reboot` — would let a second command ride along. The declared source is compiled on
 *  its own first: one that does not compile is the gate's own misconfiguration, found before the
 *  target is touched (legacy 310: a plain failure). Only then is it wrapped as `^(?:…)$` — compiling
 *  it alone is what makes the wrap safe, since `a)|(b` does not compile but its wrapped form would,
 *  with neither alternative held at both ends. */
function commandPatternOf(operationName: string, pattern: string): RegExp {
  try {
    new RegExp(pattern);
  } catch (err) {
    throw new TransportInvokeError(
      `ssh transport: operation "${operationName}"'s command_pattern is not a valid regular expression`,
      { cause: err },
    );
  }
  return new RegExp(`^(?:${pattern})$`);
}

function resolveCommand(operation: Operation, params: unknown): string {
  if (operation.binding.kind !== 'ssh') {
    throw new BindingKindMismatchError(operation.name, 'ssh', operation.binding.kind);
  }
  const bag = (params ?? {}) as Record<string, unknown>;
  // `!== undefined`, not truthiness (legacy 195): an empty `command_template` used to fall through
  // to the `params.command` path below, where a binding with no `command_pattern` checked nothing.
  if (operation.binding.command_template !== undefined) {
    if (operation.binding.command_template.trim() === '') {
      throw new TransportInvokeError(
        `ssh transport: operation "${operation.name}"'s command_template is empty`,
      );
    }
    // One shell *word* per param: the template is a remote shell line, so a raw value like
    // `eth0; reload` would run two commands. POSIX single-quoting makes a value inert for a POSIX
    // shell (review lane 5, P0-2) but not for a device CLI that does not read the quotes, so a value
    // that could cut the line there is refused (legacy 1006), and the policy table still classifies
    // the line and each part of it (legacy 148). Templates must not quote placeholders themselves.
    return renderCommandTemplate(operation.name, operation.binding.command_template, bag);
  }
  const command = bag.command;
  if (typeof command !== 'string' || command.length === 0) {
    throw new TransportInvokeError(
      `ssh transport: operation "${operation.name}" requires a string "command" param`,
    );
  }
  // Legacy 195: no pattern means nothing would check the command — the binding schema already
  // requires a template or a pattern, so this is the gate's own misconfiguration (a plain failure,
  // like a pattern that does not compile); an empty pattern is a pattern, matching no command.
  const pattern = operation.binding.command_pattern;
  if (pattern === undefined) {
    throw new TransportInvokeError(
      `ssh transport: operation "${operation.name}" has neither a command_template nor a command_pattern`,
    );
  }
  if (!commandPatternOf(operation.name, pattern).test(command)) {
    throw new SshCommandRejectedError(
      `command does not match operation "${operation.name}"'s own command_pattern (the whole command must match it)`,
    );
  }
  return command;
}

export class SshTransport implements Transport {
  readonly kind = 'ssh' as const;
  /** Authenticates with the identity file in `target`, never with a resolved credential. */
  readonly credentialRequired = false as const;
  private readonly options: SshTransportOptions;

  constructor(options: SshTransportOptions) {
    this.options = options;
  }

  unusableOperations(operations: readonly Operation[]): string[] {
    return operations
      .filter((operation) => policyAlwaysRefuses(operation, this.options.policyTable))
      .map((operation) => operation.name);
  }

  async invoke(
    operation: Operation,
    params: unknown,
    ctx: TransportInvokeContext,
  ): Promise<TransportInvokeResult> {
    void ctx;
    const command = resolveCommand(operation, params);
    assertCommandShape(command);
    const classification = classifyCommand(command, this.options.policyTable);
    assertClassificationAllowed(operation, classification);
    try {
      const run = this.options.execImpl ?? defaultSshExec;
      const { stdout, stderr } = await runWithExecTimeout(
        this.options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        `ssh transport: command for "${operation.name}"`,
        (signal) => run(this.options.target, command, { signal }),
      );
      return { data: { stdout, stderr }, detail: { command, classification } };
    } catch (err) {
      if (err instanceof TransportTimeoutError) throw err;
      if (sshFailureOutcomeUnknown(err)) {
        const failure = execFailureOf(err);
        const what =
          failure.kind === 'stopped'
            ? `the ssh command for "${operation.name}" was stopped before it answered (${failure.why})`
            : `the ssh connection for "${operation.name}" failed after the command may have started`;
        throw new TransportOutcomeUnknownError(
          `ssh transport: ${what}: ${describeExecFailure(err)} — it may have partially or fully run`,
          { cause: err },
        );
      }
      // The remote command's own exit status — never ssh's 255, which may be ssh's own failure —
      // goes with the failure, so an observe Operation that declares it means "does not exist"
      // answers as absent (`GatekeeperBase.observe`).
      const failure = execFailureOf(err);
      throw new TransportInvokeError(
        `ssh transport: command failed for "${operation.name}": ${describeExecFailure(err)}`,
        {
          cause: err,
          ...(failure.kind === 'answered' && failure.exitCode !== SSH_CLIENT_FAILURE_EXIT
            ? { targetAnswer: { exitCode: failure.exitCode } }
            : {}),
        },
      );
    }
  }

  async simulate(
    operation: Operation,
    params: unknown,
    ctx?: TransportInvokeContext,
  ): Promise<{ description: string; detail?: unknown }> {
    void ctx;
    const command = resolveCommand(operation, params);
    const classification = classifyCommand(command, this.options.policyTable);
    return {
      description: `would run over ssh: ${command}`,
      detail: { command, classification },
    };
  }
}

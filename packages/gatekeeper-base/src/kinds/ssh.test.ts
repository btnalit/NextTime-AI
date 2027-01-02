import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Operation } from '@nexttime/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  OperationRefusedError,
  TransportInvokeError,
  TransportOutcomeUnknownError,
  TransportTimeoutError,
} from '../errors.js';
import {
  SshCommandRejectedError,
  type SshExecFn,
  type SshPolicyRule,
  SshTransport,
  assertClassificationAllowed,
  assertCommandShape,
  classifyCommand,
  commandSegments,
  shellQuote,
  sshConnectionArgs,
  sshFailureOutcomeUnknown,
} from './ssh.js';

describe('ssh hardening (review lane 5 P0-1/2/3)', () => {
  it('shellQuote passes inert words through and single-quotes everything else', () => {
    expect(shellQuote('eth0')).toBe('eth0');
    expect(shellQuote('/var/log/app.log')).toBe('/var/log/app.log');
    expect(shellQuote('eth0; reload')).toBe("'eth0; reload'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote('$(id)')).toBe("'$(id)'");
  });

  it('assertCommandShape refuses option-looking and multi-line commands', () => {
    expect(() => assertCommandShape('-oProxyCommand=id')).toThrow(/must not start with "-"/);
    expect(() => assertCommandShape('  --version')).toThrow(/must not start with "-"/);
    expect(() => assertCommandShape('uptime\nrm -rf /')).toThrow(/single line/);
    expect(() => assertCommandShape('uptime')).not.toThrow();
  });

  it('assertClassificationAllowed refuses execute/unclassified commands on an observe Operation and blast-radius escalation', () => {
    const observeOp = { name: 'host.show', mode: 'observe', blast_radius: 'low' } as never;
    const executeOp = { name: 'host.run', mode: 'execute', blast_radius: 'medium' } as never;
    const unclassified = {
      mode: 'execute',
      blastRadius: 'medium',
      autoApprovable: false,
      unclassified: true,
    } as const;
    const observeLow = {
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      unclassified: false,
    } as const;
    const executeHigh = {
      mode: 'execute',
      blastRadius: 'high',
      autoApprovable: false,
      unclassified: false,
    } as const;
    expect(() => assertClassificationAllowed(observeOp, unclassified)).toThrow(/observe-class/);
    expect(() => assertClassificationAllowed(observeOp, observeLow)).not.toThrow();
    expect(() => assertClassificationAllowed(executeOp, unclassified)).not.toThrow();
    expect(() => assertClassificationAllowed(executeOp, executeHigh)).toThrow(/blast radius/);
  });
});

const POLICY_TABLE: SshPolicyRule[] = [
  { pattern: '^show\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
  { pattern: '^rm -rf\\b', mode: 'execute', blastRadius: 'high', autoApprovable: false },
];

describe('classifyCommand', () => {
  it('auto-approves a read-only "show" command', () => {
    const classification = classifyCommand('show interfaces', POLICY_TABLE);
    expect(classification).toEqual({
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      unclassified: false,
    });
  });

  it('defaults an unknown command to require_approval semantics (I17)', () => {
    const classification = classifyCommand('reboot now', POLICY_TABLE);
    expect(classification).toEqual({
      mode: 'execute',
      blastRadius: 'medium',
      autoApprovable: false,
      unclassified: true,
    });
  });

  it('flags a destructive command as high blast radius', () => {
    const classification = classifyCommand('rm -rf /data', POLICY_TABLE);
    expect(classification.blastRadius).toBe('high');
    expect(classification.autoApprovable).toBe(false);
  });

  it('matches rules in order — first match wins', () => {
    const table: SshPolicyRule[] = [
      { pattern: '.*', mode: 'execute', blastRadius: 'medium', autoApprovable: false },
      { pattern: '^show\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
    ];
    expect(classifyCommand('show version', table).mode).toBe('execute');
  });
});

const UNCLASSIFIED = {
  mode: 'execute',
  blastRadius: 'medium',
  autoApprovable: false,
  unclassified: true,
} as const;

type Classification = ReturnType<typeof classifyCommand>;

function classificationOf(rule: SshPolicyRule | undefined): Classification {
  return rule
    ? {
        mode: rule.mode,
        blastRadius: rule.blastRadius,
        autoApprovable: rule.autoApprovable,
        unclassified: false,
      }
    : UNCLASSIFIED;
}

/** The classifier before legacy 148: the first rule searched for in the whole line. */
function wholeLineOnly(command: string, table: readonly SshPolicyRule[]): Classification {
  return classificationOf(table.find((r) => new RegExp(r.pattern).test(command)));
}

/** A rule looser than the unclassified default in some field (written apart from the gate's). */
function letsThroughRef(rule: SshPolicyRule): boolean {
  return rule.mode === 'observe' || rule.blastRadius === 'low' || rule.autoApprovable;
}

/** The first rule that matches `part` when a rule that lets a command through must match at its
 *  start — wrapped in `^(?:…)` here, where the gate uses the sticky flag. */
function heldAtStartRef(part: string, table: readonly SshPolicyRule[]): Classification {
  return classificationOf(
    table.find((r) => new RegExp(letsThroughRef(r) ? `^(?:${r.pattern})` : r.pattern).test(part)),
  );
}

const MODE_ORDER = { observe: 0, execute: 1 } as const;
const RADIUS_ORDER = { low: 0, medium: 1, high: 2 } as const;

function strictestRef(classifications: readonly Classification[]): Classification {
  return classifications.reduce((a, b) => ({
    mode: MODE_ORDER[a.mode] >= MODE_ORDER[b.mode] ? a.mode : b.mode,
    blastRadius:
      RADIUS_ORDER[a.blastRadius] >= RADIUS_ORDER[b.blastRadius] ? a.blastRadius : b.blastRadius,
    autoApprovable: a.autoApprovable && b.autoApprovable,
    unclassified: a.unclassified || b.unclassified,
  }));
}

/** The classifier at legacy 148's first review: the whole line and each part, rules searched. */
function partsSearched(command: string, table: readonly SshPolicyRule[]): Classification {
  return strictestRef(
    [command, ...commandSegments(command)].map((part) => wholeLineOnly(part, table)),
  );
}

describe('legacy 148: every part of the line between command boundaries is classified', () => {
  const uptime: SshPolicyRule[] = [
    { pattern: 'uptime', mode: 'observe', blastRadius: 'low', autoApprovable: true },
  ];

  it('a rule that lets a command through no longer lets a second command ride along', () => {
    // The roadmap's acceptance line: an `uptime` rule used to classify the whole line as observe.
    expect(wholeLineOnly('reboot; uptime', uptime).mode).toBe('observe');
    expect(classifyCommand('reboot; uptime', uptime)).toEqual(UNCLASSIFIED);
    expect(classifyCommand('uptime', uptime).mode).toBe('observe');
    expect(wholeLineOnly('show x; reboot', POLICY_TABLE).mode).toBe('observe');
    expect(classifyCommand('show x; reboot', POLICY_TABLE)).toEqual(UNCLASSIFIED);
    // Every part let through: the line is let through.
    expect(classifyCommand('show a; show b | show c', POLICY_TABLE)).toEqual({
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      unclassified: false,
    });
  });

  it('cuts at every boundary character, quoted, escaped or not', () => {
    for (const boundary of [
      ';',
      '&',
      '&&',
      '|',
      '||',
      '`',
      '$(',
      ')',
      '{',
      '}',
      '[',
      ']',
      '<',
      '>',
      '\n',
      '\r',
      // No shell we know ends a command at these, but a device CLI might.
      '\v',
      '\f',
      '\u0085',
      '\u2028',
      '\u2029',
    ]) {
      const command = `show x${boundary}reboot`;
      expect(classifyCommand(command, POLICY_TABLE), JSON.stringify(command)).toEqual(UNCLASSIFIED);
    }
    // The gate does not know the remote's quoting rules: a quote or backslash it read one way and
    // the remote another would hide a command, so a quoted or escaped boundary cuts too.
    for (const command of ["show 'x;reboot'", 'show "x;reboot"', 'show x\\;reboot']) {
      expect(classifyCommand(command, POLICY_TABLE), command).toEqual(UNCLASSIFIED);
    }
    expect(commandSegments(' show a ;; | show b ')).toEqual(['show a', 'show b']);
    expect(commandSegments('')).toEqual([]);
  });

  it('a rule that holds a command back holds back every line it did, and finds it behind a boundary too', () => {
    // Whole line: as before (`^show\b` matched first and the line read as observe/low).
    expect(wholeLineOnly('show $(rm -rf /)', POLICY_TABLE).mode).toBe('observe');
    expect(classifyCommand('show $(rm -rf /)', POLICY_TABLE)).toEqual({
      mode: 'execute',
      blastRadius: 'high',
      autoApprovable: false,
      unclassified: false,
    });
    expect(wholeLineOnly('cd /; rm -rf x', POLICY_TABLE).blastRadius).toBe('medium');
    expect(classifyCommand('cd /; rm -rf x', POLICY_TABLE).blastRadius).toBe('high');
    // A rule written to search anywhere still classifies the whole line first, as before.
    const anywhere: SshPolicyRule[] = [
      { pattern: 'rm -rf', mode: 'execute', blastRadius: 'high', autoApprovable: false },
      { pattern: '^show\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
    ];
    expect(classifyCommand('show x rm -rf y', anywhere).blastRadius).toBe('high');
    // A rule written across a boundary finds it only in the whole line, which is still classified.
    const pipeToShell: SshPolicyRule[] = [
      { pattern: '\\|\\s*sh\\b', mode: 'execute', blastRadius: 'high', autoApprovable: false },
      ...POLICY_TABLE,
    ];
    expect(classifyCommand('show x | sh', pipeToShell).blastRadius).toBe('high');
    expect(classifyCommand('rm -rf /data', POLICY_TABLE).blastRadius).toBe('high');
  });

  it('a rule that lets a command through lets a part through only from the part’s start', () => {
    // #501's review of #1687: the rule's word in a comment, an argument or a path.
    for (const command of ['reboot #uptime', 'reboot uptime', 'rm -rf /srv/uptime']) {
      expect(wholeLineOnly(command, uptime).mode, command).toBe('observe');
      expect(classifyCommand(command, uptime), command).toEqual(UNCLASSIFIED);
    }
    // The second rule anchors only its first branch; grouped so the `^` visibly binds that branch.
    for (const pattern of ['uptime$', '(?:^show\\b|uptime)']) {
      const table: SshPolicyRule[] = [
        { pattern, mode: 'observe', blastRadius: 'low', autoApprovable: true },
      ];
      expect(classifyCommand('reboot #uptime', table), pattern).toEqual(UNCLASSIFIED);
      expect(classifyCommand('uptime', table).mode, pattern).toBe('observe');
    }
    // A part is trimmed before it is read, so a blank before the command is no part's start.
    expect(classifyCommand('  uptime', uptime).mode).toBe('observe');
    expect(classifyCommand('show a; show b', POLICY_TABLE).mode).toBe('observe');
    // Each field that lets a command through makes a rule one that must match at the start.
    const looserIn: [string, SshPolicyRule][] = [
      [
        'mode',
        { pattern: 'uptime', mode: 'observe', blastRadius: 'medium', autoApprovable: false },
      ],
      [
        'blast radius',
        { pattern: 'uptime', mode: 'execute', blastRadius: 'low', autoApprovable: false },
      ],
      [
        'auto-approval',
        { pattern: 'uptime', mode: 'execute', blastRadius: 'medium', autoApprovable: true },
      ],
    ];
    for (const [field, rule] of looserIn) {
      expect(classifyCommand('reboot uptime', [rule]), field).toEqual(UNCLASSIFIED);
      expect(classifyCommand('uptime', [rule]).unclassified, field).toBe(false);
    }
  });

  it('a rule that holds a command back is still found anywhere in a part, ahead of a later rule that lets it through', () => {
    const table: SshPolicyRule[] = [
      { pattern: 'uptime', mode: 'observe', blastRadius: 'low', autoApprovable: true },
      { pattern: 'reboot', mode: 'execute', blastRadius: 'high', autoApprovable: false },
      { pattern: '^foo\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
    ];
    // Searched, `uptime` matches first; held at the start, `uptime` does not match, `reboot` does
    // (searched for — it holds back), and it comes before `^foo\b`.
    expect(classifyCommand('foo uptime reboot', table)).toEqual({
      mode: 'execute',
      blastRadius: 'high',
      autoApprovable: false,
      unclassified: false,
    });
    // A rule that both lets through and holds back keeps holding back wherever a part holds it.
    const mixed: SshPolicyRule[] = [
      { pattern: '^x\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
      { pattern: 'reboot', mode: 'execute', blastRadius: 'high', autoApprovable: true },
    ];
    expect(classifyCommand('x; y reboot', mixed)).toEqual({
      mode: 'execute',
      blastRadius: 'high',
      autoApprovable: false,
      unclassified: true,
    });
  });

  it('never classifies a line looser than the whole-line classifier did, in any field', () => {
    // mulberry32: a fixed, well-spread sequence (an LCG in doubles loses precision past 2^53).
    let seed = 148;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pieces = [
      'show',
      'x',
      'uptime',
      'reboot',
      'rm -rf',
      '/',
      ' ',
      ' ',
      ';',
      '&&',
      '|',
      '$(',
      ')',
      "'",
      '"',
      '`',
      '{',
      '}',
      '[',
      ']',
      '>',
      '<',
      '&',
      'cd',
      '\\',
      'show x',
      '#',
      'foo',
      '\v',
      '\u2028',
    ];
    const tables: SshPolicyRule[][] = [
      POLICY_TABLE,
      uptime,
      [
        { pattern: 'rm -rf', mode: 'execute', blastRadius: 'high', autoApprovable: false },
        { pattern: 'uptime|show', mode: 'observe', blastRadius: 'low', autoApprovable: true },
        { pattern: '^cd\\b', mode: 'execute', blastRadius: 'low', autoApprovable: true },
        { pattern: ';\\s*reboot', mode: 'execute', blastRadius: 'high', autoApprovable: false },
      ],
      [
        { pattern: '.*', mode: 'execute', blastRadius: 'medium', autoApprovable: false },
        { pattern: '^show\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
      ],
      [
        { pattern: 'uptime', mode: 'observe', blastRadius: 'low', autoApprovable: true },
        { pattern: 'reboot', mode: 'execute', blastRadius: 'high', autoApprovable: false },
        { pattern: '^foo\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
      ],
      [
        { pattern: '^cd\\b', mode: 'observe', blastRadius: 'low', autoApprovable: true },
        { pattern: 'reboot', mode: 'execute', blastRadius: 'high', autoApprovable: true },
        { pattern: 'x', mode: 'execute', blastRadius: 'low', autoApprovable: false },
      ],
    ];
    const MODE = MODE_ORDER;
    const RADIUS = RADIUS_ORDER;
    const lines = new Set<string>();
    while (lines.size < 5_000) {
      const n = 1 + Math.floor(random() * 6);
      let line = '';
      for (let i = 0; i < n; i += 1) line += pieces[Math.floor(random() * pieces.length)];
      lines.add(line);
    }
    // Each line's checks are collected and asserted once at the end: 30,000 lines with a dozen
    // `expect` calls each took longer than the default timeout on a loaded CI runner.
    const looser: string[] = [];
    const notExact: string[] = [];
    let tighter = 0;
    let tighterThanSearched = 0;
    for (const table of tables) {
      for (const line of lines) {
        const after = classifyCommand(line, table);
        const whole = wholeLineOnly(line, table);
        const searched = partsSearched(line, table);
        // Never looser than the whole-line classifier, nor than parts searched only.
        for (const before of [whole, searched]) {
          if (
            MODE[after.mode] < MODE[before.mode] ||
            RADIUS[after.blastRadius] < RADIUS[before.blastRadius] ||
            (after.autoApprovable && !before.autoApprovable) ||
            (!after.unclassified && before.unclassified)
          ) {
            looser.push(line);
          }
        }
        // Exactly: the whole line, and each part searched and held at its start.
        const parts = commandSegments(line);
        const expected = strictestRef([
          whole,
          ...parts.map((part) => wholeLineOnly(part, table)),
          ...parts.map((part) => heldAtStartRef(part, table)),
        ]);
        if (!isDeepStrictEqual(after, expected)) notExact.push(line);
        if (JSON.stringify(after) !== JSON.stringify(whole)) tighter += 1;
        if (JSON.stringify(after) !== JSON.stringify(searched)) tighterThanSearched += 1;
      }
    }
    expect(looser).toEqual([]);
    expect(notExact).toEqual([]);
    // The corpus does reach lines each step tightens (not a vacuous pass).
    expect(tighter).toBeGreaterThan(1_000);
    expect(tighterThanSearched).toBeGreaterThan(100);
  });
});

describe('SshTransport', () => {
  const patternOperation: Operation = {
    name: 'run_command',
    binding: { kind: 'ssh', command_pattern: '.*' },
    params_schema: {},
    mode: 'execute',
    blast_radius: 'high',
    reversibility: false,
    auto_approvable: false,
    await_decision: true,
    reads: [],
    writes: [],
  };

  const BOUNDED_SESSION_ARGS = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
  ];

  it('builds ssh argv with -n, BatchMode and connection bounds always, and host-key options only when configured', () => {
    expect(sshConnectionArgs({ host: 'h', user: 'u' })).toEqual([
      '-n',
      ...BOUNDED_SESSION_ARGS,
      'u@h',
    ]);
    // Legacy 287: the ssh client's own log goes to its own file, before the destination.
    expect(
      sshConnectionArgs({ host: 'h', user: 'u' }, { clientLogFile: '/tmp/x/client.log' }),
    ).toEqual(['-n', ...BOUNDED_SESSION_ARGS, '-E', '/tmp/x/client.log', 'u@h']);
    expect(
      sshConnectionArgs({
        host: 'h',
        user: 'u',
        port: 2222,
        identityFile: '/k/id',
        strictHostKeyChecking: 'no',
        knownHostsFile: '/dev/null',
      }),
    ).toEqual([
      '-n',
      '-i',
      '/k/id',
      '-p',
      '2222',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      ...BOUNDED_SESSION_ARGS,
      'u@h',
    ]);
  });

  // R-51: a remote command waiting on stdin never returned, leaking the child and pinning the
  // apply key. `-n` (above) gives it EOF; the exec timeout is the backstop for anything else that
  // hangs — the child is killed (its signal aborted) and the call fails as a timeout.
  it('kills a command that never returns at the exec timeout and fails with TransportTimeoutError', async () => {
    let seenSignal: AbortSignal | undefined;
    const execImpl = vi.fn(
      (_target: unknown, _command: string, { signal }: { signal: AbortSignal }) =>
        new Promise<{ stdout: string; stderr: string }>(() => {
          seenSignal = signal; // waits forever, like a command blocked on stdin
        }),
    );
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl,
      execTimeoutMs: 30,
    });
    const failure = transport.invoke(patternOperation, { command: 'read line' }, {});
    await expect(failure).rejects.toBeInstanceOf(TransportTimeoutError);
    await expect(failure).rejects.toThrow(/timed out after 30 ms and was killed/);
    expect(seenSignal?.aborted).toBe(true);
  });

  it('a command rejected before it runs is a refusal (403 path, key released), not a transport failure', async () => {
    const narrowOperation: Operation = {
      ...patternOperation,
      binding: { kind: 'ssh', command_pattern: '^show\\b' },
    };
    const execImpl = vi.fn();
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl,
    });
    await expect(
      transport.invoke(narrowOperation, { command: 'reboot now' }, {}),
    ).rejects.toSatisfy(
      (err) => err instanceof SshCommandRejectedError && err instanceof OperationRefusedError,
    );
    await expect(
      transport.invoke(patternOperation, { command: '-oProxyCommand=id' }, {}),
    ).rejects.toBeInstanceOf(OperationRefusedError);
    expect(execImpl).not.toHaveBeenCalled();
  });

  it("surfaces ssh's own message and exit code in the transport error (diagnosable failure reason)", async () => {
    const execImpl = vi.fn(async () => {
      throw Object.assign(new Error('Command failed: ssh'), {
        stderr: '',
        sshClientLog: 'Host key verification failed.\n',
        code: 255,
      });
    });
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl,
    });
    await expect(
      transport.invoke(patternOperation, { command: 'show interfaces' }, {}),
    ).rejects.toThrow(/ssh client: untrusted: Host key verification failed\. \(exit 255\)/);
  });

  it('never repeats the command line Node puts in a failed command’s message (identity file, target, rendered params)', async () => {
    const execImpl = vi.fn(async () => {
      throw Object.assign(
        new Error(
          "Command failed: ssh -n -i /run/secrets/id_ed25519 -p 22 admin@198.51.100.10 -- mysql -p'hunter2-synthetic'\n",
        ),
        { stderr: '', code: 1, signal: null, cmd: 'ssh … mysql -p…' },
      );
    });
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl,
    });
    const failure: unknown = await transport
      .invoke(patternOperation, { command: 'show interfaces' }, {})
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(failure).toBeInstanceOf(Error);
    const { message } = failure as Error;
    expect(message).toMatch(/the command failed with no output on stderr \(exit 1\)/);
    expect(message).not.toMatch(/hunter2|id_ed25519|198\.51\.100\.10|Command failed/);
  });

  it('execFiles ssh with connection args and the literal command as the last argument (no local shell)', async () => {
    const execImpl = vi.fn(async () => ({ stdout: 'ok', stderr: '' }));
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl,
    });

    const result = await transport.invoke(patternOperation, { command: 'show interfaces' }, {});

    expect(execImpl).toHaveBeenCalledWith(
      { host: '198.51.100.10', user: 'admin' },
      'show interfaces',
      { signal: expect.any(AbortSignal) },
    );
    expect(result.data).toEqual({ stdout: 'ok', stderr: '' });
    expect((result.detail as { classification: unknown }).classification).toEqual({
      mode: 'observe',
      blastRadius: 'low',
      autoApprovable: true,
      unclassified: false,
    });
  });

  it('rejects a command that does not match its own operation command_pattern', async () => {
    const narrowOperation: Operation = {
      ...patternOperation,
      binding: { kind: 'ssh', command_pattern: '^show\\b' },
    };
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl: vi.fn(),
    });
    await expect(transport.invoke(narrowOperation, { command: 'reboot now' }, {})).rejects.toThrow(
      /does not match operation/,
    );
  });

  it('fails before touching the target, as a plain transport failure, on a missing param or a command_pattern that does not compile (legacy 310)', async () => {
    const execImpl = vi.fn();
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl,
    });
    const badPattern: Operation = {
      ...patternOperation,
      binding: { kind: 'ssh', command_pattern: '^show(' },
    };
    await expect(transport.invoke(badPattern, { command: 'show x' }, {})).rejects.toThrow(
      /command_pattern is not a valid regular expression/,
    );
    await expect(transport.invoke(badPattern, { command: 'show x' }, {})).rejects.toBeInstanceOf(
      TransportInvokeError,
    );
    await expect(transport.invoke(patternOperation, {}, {})).rejects.toBeInstanceOf(
      TransportInvokeError,
    );
    const templateOperation: Operation = {
      ...patternOperation,
      binding: { kind: 'ssh', command_template: 'show interface {name}' },
    };
    await expect(transport.invoke(templateOperation, {}, {})).rejects.toThrow(
      /missing param "name"/,
    );
    await expect(transport.invoke(templateOperation, {}, {})).rejects.toBeInstanceOf(
      TransportInvokeError,
    );
    expect(execImpl).not.toHaveBeenCalled();
  });

  describe('legacy 195: a command_pattern must match the whole command', () => {
    const transportWith = (
      execImpl = vi.fn<SshExecFn>(async () => ({ stdout: '', stderr: '' })),
    ) => ({
      execImpl,
      transport: new SshTransport({
        target: { host: '198.51.100.10', user: 'admin' },
        policyTable: POLICY_TABLE,
        execImpl,
      }),
    });
    const withPattern = (command_pattern: string): Operation => ({
      ...patternOperation,
      binding: { kind: 'ssh', command_pattern },
    });

    it('refuses a command that only starts with, ends with or contains a match — nothing runs', async () => {
      const { transport, execImpl } = transportWith();
      const show = withPattern('^show [a-z0-9]+');
      for (const command of ['show eth0; reboot', 'show eth0 && reboot', 'show eth0 $(reboot)']) {
        await expect(transport.invoke(show, { command }, {})).rejects.toSatisfy(
          (err) =>
            err instanceof SshCommandRejectedError &&
            /does not match operation "run_command"'s own command_pattern \(the whole command must match it\)/.test(
              (err as Error).message,
            ),
        );
      }
      // Without `^`/`$` the declared text still has to be the whole line.
      const uptime = withPattern('uptime');
      await expect(transport.invoke(uptime, { command: 'reboot; uptime' }, {})).rejects.toThrow(
        SshCommandRejectedError,
      );
      await expect(transport.invoke(uptime, { command: 'uptime -p' }, {})).rejects.toThrow(
        SshCommandRejectedError,
      );
      // simulate (the preview) refuses the same command.
      await expect(transport.simulate(show, { command: 'show eth0; reboot' })).rejects.toThrow(
        SshCommandRejectedError,
      );
      expect(execImpl).not.toHaveBeenCalled();
    });

    it('runs a command the pattern matches in full, whether or not the pattern writes ^ and $', async () => {
      const { transport, execImpl } = transportWith();
      await transport.invoke(withPattern('^show [a-z0-9]+'), { command: 'show eth0' }, {});
      await transport.invoke(withPattern('uptime'), { command: 'uptime' }, {});
      // An alternation is held at both ends as a whole, not just its first and last branch.
      const either = withPattern('uptime|show [a-z0-9]+');
      await transport.invoke(either, { command: 'show eth1' }, {});
      for (const command of ['uptime; reboot', 'reboot; show eth1']) {
        await expect(transport.invoke(either, { command }, {})).rejects.toThrow(
          SshCommandRejectedError,
        );
      }
      // The accept-s2 fixture's `.*` still admits any single-line command.
      await transport.invoke(withPattern('.*'), { command: 'show eth0; uptime' }, {});
      expect(execImpl.mock.calls.map((call) => call[1])).toEqual([
        'show eth0',
        'uptime',
        'show eth1',
        'show eth0; uptime',
      ]);
    });

    it('compiles the declared pattern on its own first: an unbalanced ")" is refused, not wrapped into a valid one', async () => {
      const { transport, execImpl } = transportWith();
      // `^(?:show)|(reboot)$` would compile, with neither branch held at both ends.
      const unbalanced = withPattern('show)|(reboot');
      await expect(transport.invoke(unbalanced, { command: 'show; rm x' }, {})).rejects.toThrow(
        /command_pattern is not a valid regular expression/,
      );
      await expect(
        transport.invoke(unbalanced, { command: 'show; rm x' }, {}),
      ).rejects.toBeInstanceOf(TransportInvokeError);
      expect(execImpl).not.toHaveBeenCalled();
    });

    it('an empty command_pattern matches no command; an empty command_template is a plain failure, no longer a fall-through to params.command', async () => {
      const { transport, execImpl } = transportWith();
      await expect(transport.invoke(withPattern(''), { command: 'reboot' }, {})).rejects.toThrow(
        SshCommandRejectedError,
      );
      for (const command_template of ['', ' ']) {
        const emptyTemplate: Operation = {
          ...patternOperation,
          binding: { kind: 'ssh', command_template },
        };
        await expect(transport.invoke(emptyTemplate, { command: 'reboot' }, {})).rejects.toThrow(
          /command_template is empty/,
        );
        await expect(
          transport.invoke(emptyTemplate, { command: 'reboot' }, {}),
        ).rejects.toBeInstanceOf(TransportInvokeError);
      }
      expect(execImpl).not.toHaveBeenCalled();
    });

    it('a binding with neither a template nor a pattern is a plain failure, not a pass', async () => {
      const { transport, execImpl } = transportWith();
      const neither = {
        ...patternOperation,
        binding: { kind: 'ssh' },
      } as unknown as Operation;
      await expect(transport.invoke(neither, { command: 'reboot' }, {})).rejects.toThrow(
        /has neither a command_template nor a command_pattern/,
      );
      await expect(transport.invoke(neither, { command: 'reboot' }, {})).rejects.toBeInstanceOf(
        TransportInvokeError,
      );
      expect(execImpl).not.toHaveBeenCalled();
    });

    it("the README's pattern admits plain arguments and refuses a second command; a loose `.*` tail does not (#1346 review)", async () => {
      const { transport, execImpl } = transportWith();
      const recommended = withPattern('show( [A-Za-z0-9_./:@%+=,-]+)*');
      for (const command of ['show', 'show interfaces', 'show ip route 192.0.2.0/24']) {
        await transport.invoke(recommended, { command }, {});
      }
      const riders = [
        'show x; reboot',
        'show x && reboot',
        'show $(reboot)',
        'show `reboot`',
        'show x | sh',
        'show x > /tmp/out',
        "show 'a b'",
      ];
      for (const command of riders) {
        await expect(transport.invoke(recommended, { command }, {})).rejects.toThrow(
          SshCommandRejectedError,
        );
      }
      expect(execImpl).toHaveBeenCalledTimes(3);
      // What the README warns about: anything may follow, so every rider matches in full.
      const loose = withPattern('show\\b.*');
      for (const command of riders) {
        await transport.invoke(loose, { command }, {});
      }
      expect(execImpl).toHaveBeenCalledTimes(3 + riders.length);
    });

    it('a policy table rule is still searched for anywhere: classification is unchanged', () => {
      expect(classifyCommand('rm -rf /data', POLICY_TABLE).blastRadius).toBe('high');
      expect(classifyCommand('show interfaces', POLICY_TABLE).mode).toBe('observe');
    });
  });

  describe('legacy 148: the policy table classifies every part of the line', () => {
    const transportWith = () => {
      const execImpl = vi.fn<SshExecFn>(async () => ({ stdout: '', stderr: '' }));
      return {
        execImpl,
        transport: new SshTransport({
          target: { host: '198.51.100.10', user: 'admin' },
          policyTable: POLICY_TABLE,
          execImpl,
        }),
      };
    };

    it('an observe Operation with a loose pattern no longer runs a second command — nothing runs', async () => {
      const { transport, execImpl } = transportWith();
      const looseObserve: Operation = {
        ...patternOperation,
        name: 'show_anything',
        binding: { kind: 'ssh', command_pattern: 'show\\b.*' },
        mode: 'observe',
        blast_radius: 'low',
        auto_approvable: true,
        await_decision: false,
      };
      for (const command of [
        'show x; reboot',
        'show x && reboot',
        'show $(reboot)',
        'show x | sh',
      ]) {
        await expect(transport.invoke(looseObserve, { command }, {})).rejects.toSatisfy(
          (err) =>
            err instanceof SshCommandRejectedError &&
            /is observe-class but the command classifies as unclassified/.test(
              (err as Error).message,
            ),
        );
      }
      expect(execImpl).not.toHaveBeenCalled();
      await transport.invoke(looseObserve, { command: 'show x' }, {});
      await transport.invoke(looseObserve, { command: 'show x | show y' }, {});
      expect(execImpl).toHaveBeenCalledTimes(2);
      // The preview says what the run would: the line as unclassified.
      const preview = await transport.simulate(looseObserve, { command: 'show x; reboot' });
      expect((preview.detail as { classification: unknown }).classification).toEqual(UNCLASSIFIED);
    });

    it('a command a deny rule finds behind a boundary is held to its blast radius', async () => {
      const { transport, execImpl } = transportWith();
      const medium: Operation = { ...patternOperation, blast_radius: 'medium' };
      await expect(transport.invoke(medium, { command: 'cd /; rm -rf x' }, {})).rejects.toThrow(
        /blast radius "high", above the operation's declared "medium"/,
      );
      expect(execImpl).not.toHaveBeenCalled();
      // The accept-s2 shape (`.*`, execute, high) still runs it: high is what it declared.
      await transport.invoke(patternOperation, { command: 'cd /; rm -rf x' }, {});
      expect(execImpl).toHaveBeenCalledTimes(1);
    });

    it("a template's own text is cut and classified like any other line", async () => {
      const { transport, execImpl } = transportWith();
      const observeTemplate = (command_template: string): Operation => ({
        ...patternOperation,
        name: 'show_interface',
        binding: { kind: 'ssh', command_template },
        mode: 'observe',
        blast_radius: 'low',
      });
      await transport.invoke(observeTemplate('show interface {name}'), { name: 'eth0' }, {});
      expect(execImpl).toHaveBeenCalledTimes(1);
      // The operator's own text after the value is cut: an observe Operation refuses the part no
      // rule lets through. (A value can no longer hold a boundary at all — legacy 1006, below.)
      await expect(
        transport.invoke(observeTemplate('show interface {name}; reboot'), { name: 'eth0' }, {}),
      ).rejects.toThrow(/observe-class but the command classifies as unclassified/);
      // A part the table lets through is let through.
      await transport.invoke(
        observeTemplate('show interface {name}; show b'),
        { name: 'eth0' },
        {},
      );
      expect(execImpl).toHaveBeenCalledTimes(2);
      expect(execImpl).toHaveBeenLastCalledWith(
        expect.anything(),
        'show interface eth0; show b',
        expect.anything(),
      );
    });
  });

  describe('legacy 1006: a command_template value cannot cut the line or be an option', () => {
    const transportWith = () => {
      const execImpl = vi.fn<SshExecFn>(async () => ({ stdout: '', stderr: '' }));
      return {
        execImpl,
        transport: new SshTransport({
          target: { host: '198.51.100.10', user: 'admin' },
          policyTable: POLICY_TABLE,
          execImpl,
        }),
      };
    };
    const templateOperation = (
      command_template: string,
      overrides: Partial<Operation> = {},
    ): Operation => ({
      ...patternOperation,
      name: 'interface_set',
      binding: { kind: 'ssh', command_template },
      ...overrides,
    });
    // Every mode: the declared one does not matter — the gate cannot know how the remote reads
    // the value. Medium and auto-approvable is the shape 1006 is about: after one "always allow"
    // the policy engine lets it run with no person looking.
    const everyShape: Partial<Operation>[] = [
      { mode: 'observe', blast_radius: 'low', auto_approvable: true, await_decision: false },
      { mode: 'execute', blast_radius: 'low', auto_approvable: true },
      { mode: 'execute', blast_radius: 'medium', auto_approvable: true },
      { mode: 'execute', blast_radius: 'high', auto_approvable: false },
    ];
    const refusedValues: Array<[value: string, holds: RegExp]> = [
      ['secret1; reboot', /a command boundary/],
      ['secret1 && reboot', /a command boundary/],
      ['secret1 | sh', /a command boundary/],
      ['secret1`reboot`', /a command boundary/],
      ['secret1$(reboot)', /a command boundary/],
      ['secret1 [/system reboot]', /a command boundary/],
      ['secret1 do={/system reboot}', /a command boundary/],
      ['secret1 > /etc/passwd', /a command boundary/],
      ['secret1 < /etc/shadow', /a command boundary/],
      ['secret1\nreboot', /a command boundary/],
      ['secret1\u2028reboot', /a command boundary/],
      ['secret1\vreboot', /a command boundary/],
      ["secret1' reboot '", /a quote or a backslash/],
      ['secret1" reboot "', /a quote or a backslash/],
      ['secret1\\', /a quote or a backslash/],
      ['secret1\u0000', /a control character/],
      ['secret1\u001b[2J', /a command boundary/],
      ['secret1\u001b', /a control character/],
      ['secret1\u001f', /a control character/],
      ['secret1\u007f', /a control character/],
      // Whitespace: on a remote that does not read single quotes, `'x disabled=yes'` is an
      // argument the template never had.
      ['secret1 disabled=yes', /whitespace/],
      ['secret1\tdisabled=yes', /whitespace/],
      ['secret1\u00a0x', /whitespace/],
      ['secret1\u3000x', /whitespace/],
      [' secret1', /whitespace/],
    ];

    it('a value holding a command boundary, a quote, a backslash, a control character or whitespace is refused on every Operation, before anything runs', async () => {
      const { transport, execImpl } = transportWith();
      for (const shape of everyShape) {
        const operation = templateOperation('/interface set {name} comment={comment}', shape);
        for (const [value, holds] of refusedValues) {
          for (const params of [
            { name: value, comment: 'x' },
            { name: 'ether1', comment: value },
          ]) {
            const refusal = await transport.invoke(operation, params, {}).then(
              () => undefined,
              (err: unknown) => err,
            );
            expect(refusal).toBeInstanceOf(SshCommandRejectedError);
            expect(refusal).toBeInstanceOf(OperationRefusedError);
            const message = (refusal as Error).message;
            expect(message).toMatch(holds);
            expect(message).toMatch(/takes a command_pattern binding that allows them/);
            expect(message).toMatch(
              params.name === value ? /param "name" of operation/ : /param "comment" of operation/,
            );
            // The refusal names the param, never its value: a template may take a password.
            expect(message).not.toContain('secret1');
            // The preview refuses it the same way, so no one approves a line that would not run.
            await expect(transport.simulate(operation, params)).rejects.toBeInstanceOf(
              SshCommandRejectedError,
            );
          }
        }
      }
      expect(execImpl).not.toHaveBeenCalled();
    });

    it('a value without them is one word on any remote, quoted for the characters a POSIX shell would expand', async () => {
      const { transport, execImpl } = transportWith();
      const operation = templateOperation('/interface set {name} comment={comment}');
      for (const [comment, sent] of [
        ['$HOME*?~!#', "'$HOME*?~!#'"],
        ['上联', "'上联'"],
        ['', "''"],
        ['a=b,c:d@e/f.g%h+i-j', 'a=b,c:d@e/f.g%h+i-j'],
      ] as const) {
        await transport.invoke(operation, { name: 'ether1', comment }, {});
        expect(execImpl).toHaveBeenLastCalledWith(
          expect.anything(),
          `/interface set ether1 comment=${sent}`,
          expect.anything(),
        );
      }
      // Not a string: what `String()` makes of it is checked the same way.
      await transport.invoke(operation, { name: 'ether1', comment: 42 }, {});
      expect(execImpl).toHaveBeenLastCalledWith(
        expect.anything(),
        '/interface set ether1 comment=42',
        expect.anything(),
      );
      await expect(
        transport.invoke(operation, { name: 'ether1', comment: ['a', 'b'] }, {}),
      ).resolves.toBeDefined();
      await expect(
        transport.invoke(operation, { name: 'ether1', comment: { a: 1 } }, {}),
      ).rejects.toThrow(/param "comment" of operation "interface_set" holds a command boundary/);
    });

    it('a word that does not start with "-" in the template may not start with "-" once filled in (external review X5, as cli.ts)', async () => {
      const { transport, execImpl } = transportWith();
      for (const [template, params] of [
        ['ping {host}', { host: '-oProxyCommand=x' }],
        ['ping {host}', { host: '--help' }],
        ['ping {host}', { host: '-' }],
        ['ping {a}{b}', { a: '', b: '-f' }],
        ['ping {a}-f', { a: '' }],
        ['{cmd} x', { cmd: '-v' }],
      ] as const) {
        const operation = templateOperation(template);
        await expect(transport.invoke(operation, params, {})).rejects.toSatisfy(
          (err) =>
            err instanceof SshCommandRejectedError &&
            /would start with "-" with these params: the remote program would read it as an option/.test(
              (err as Error).message,
            ),
        );
      }
      expect(execImpl).not.toHaveBeenCalled();
      // The operator's own option takes a value that starts with "-"; a word with literal text
      // before the value is not an option; a value that only has a "-" later is fine.
      for (const [template, params, sent] of [
        ['ping --count={n} {host}', { n: '-1', host: 'h' }, 'ping --count=-1 h'],
        ['ping -c{n} {host}', { n: '-1', host: 'h' }, 'ping -c-1 h'],
        ['ping x{n}', { n: '-1' }, 'ping x-1'],
        ['ping {host}', { host: 'a-b' }, 'ping a-b'],
      ] as const) {
        await transport.invoke(templateOperation(template), params, {});
        expect(execImpl).toHaveBeenLastCalledWith(expect.anything(), sent, expect.anything());
      }
    });

    it('a template word that quotes or escapes a placeholder itself is refused, whatever the value (credentials seat on #1813)', async () => {
      const { transport, execImpl } = transportWith();
      for (const template of [
        'ls "{a}"',
        "ls '{a}'",
        "ls ''{a}",
        'ls \\{a}',
        'ls x"{a}"y',
        'ls --name="{a}"',
      ]) {
        for (const a of ['-la', 'x']) {
          const operation = templateOperation(template);
          for (const attempt of [
            transport.invoke(operation, { a }, {}),
            transport.simulate(operation, { a }),
          ]) {
            await expect(attempt).rejects.toSatisfy(
              (err) =>
                err instanceof SshCommandRejectedError &&
                /quotes or escapes a placeholder itself: the gate quotes each value — write the placeholder bare/.test(
                  (err as Error).message,
                ),
            );
          }
        }
      }
      expect(execImpl).not.toHaveBeenCalled();
      // A quote in a word without a placeholder is the operator's own literal text.
      await transport.invoke(templateOperation("grep 'up' {file}"), { file: 'log' }, {});
      expect(execImpl).toHaveBeenLastCalledWith(
        expect.anything(),
        "grep 'up' log",
        expect.anything(),
      );
    });

    it('a template of many "{" with no "}" is read in linear time (CodeQL js/polynomial-redos)', async () => {
      const { transport } = transportWith();
      const started = Date.now();
      const preview = await transport.simulate(
        templateOperation(`echo ${'{'.repeat(100_000)}x`),
        {},
      );
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(preview.description).toContain('{{{');
      // `{a{b}` is the placeholder `{b}` after the literal `{a`.
      await transport.invoke(templateOperation('echo {a{b}'), { b: 'v' }, {});
    });

    it("keeps the template's whitespace; a placeholder lies within one word, as in cli.ts", async () => {
      const { transport, execImpl } = transportWith();
      await transport.invoke(templateOperation('show  interface\t{name}'), { name: 'eth0' }, {});
      expect(execImpl).toHaveBeenLastCalledWith(
        expect.anything(),
        'show  interface\teth0',
        expect.anything(),
      );
      // `{iface name}` spans two words: literal text, not a placeholder (no param is asked for).
      const preview = await transport.simulate(templateOperation('show {iface name}'), {});
      expect(preview.description).toBe('would run over ssh: show {iface name}');
    });
  });

  it('renders a command_template binding like the cli transport', async () => {
    const templateOperation: Operation = {
      ...patternOperation,
      binding: { kind: 'ssh', command_template: 'show interface {name}' },
    };
    const execImpl = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const transport = new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl,
    });
    await transport.invoke(templateOperation, { name: 'eth0' }, {});
    expect(execImpl).toHaveBeenCalledWith(
      { host: '198.51.100.10', user: 'admin' },
      'show interface eth0',
      { signal: expect.any(AbortSignal) },
    );
  });
});

// Legacy 287: ssh exits 255 both when the session never started (nothing ran) and when it dropped
// mid-command (it may have run). Only ssh's own last word, in its own log (`-E`), tells them apart.
describe('legacy 1185: Operations the policy refuses whatever their params are', () => {
  const op = (name: string, over: Partial<Operation> & { template?: string } = {}): Operation => {
    const { template = 'uptime', ...rest } = over;
    return {
      name,
      binding: { kind: 'ssh', command_template: template },
      params_schema: {},
      mode: 'observe',
      blast_radius: 'low',
      reversibility: false,
      auto_approvable: true,
      await_decision: false,
      reads: [],
      writes: [],
      ...rest,
    };
  };
  const observeLow = (pattern: string): SshPolicyRule => ({
    pattern,
    mode: 'observe',
    blastRadius: 'low',
    autoApprovable: true,
  });
  const transport = (policyTable: readonly SshPolicyRule[]) =>
    new SshTransport({
      target: { host: 'h', user: 'u' },
      policyTable,
      execImpl: async () => ({ stdout: 'ran', stderr: '' }),
    });
  const ctx = { onBehalfOf: undefined, credential: {} };

  it('names every read when there is no policy, and none once a rule matches', () => {
    const reads = [op('up'), op('route', { template: 'ip route show {table}' })];
    expect(transport([]).unusableOperations(reads)).toEqual(['up', 'route']);
    expect(transport([observeLow('^(uptime|ip route)')]).unusableOperations(reads)).toEqual([]);
  });

  it('names a fixed command no rule lets run, though the table has other read rules', () => {
    const table = [observeLow('^df$'), { ...observeLow('^free$'), blastRadius: 'high' as const }];
    const ops = [
      op('up'),
      op('disk', { template: 'df' }),
      op('memory', { template: 'free' }),
      op('both', { template: 'df; uptime' }),
    ];
    expect(transport(table).unusableOperations(ops)).toEqual(['up', 'memory', 'both']);
  });

  it('claims nothing about a command that depends on its params while some rule could allow it', () => {
    const table = [observeLow('^df$')];
    const byPattern = op('any', { binding: { kind: 'ssh', command_pattern: 'uptime.*' } });
    expect(
      transport(table).unusableOperations([op('p', { template: 'x {a}' }), byPattern]),
    ).toEqual([]);
  });

  it('names a command that depends on its params exactly while no rule within its declared blast radius could let it run', () => {
    const rule = (mode: 'observe' | 'execute', blastRadius: 'low' | 'medium' | 'high') => ({
      ...observeLow('^x a$'),
      mode,
      blastRadius,
    });
    const named = (over: Partial<Operation>, ...table: SshPolicyRule[]) =>
      transport(table).unusableOperations([op('p', { template: 'x {a}', ...over })]).length > 0;
    // A read needs a read rule, and one within what it declares.
    expect(named({}, rule('execute', 'low'))).toBe(true);
    expect(named({}, rule('observe', 'medium'))).toBe(true);
    expect(named({ blast_radius: 'medium' }, rule('observe', 'medium'))).toBe(false);
    // A low change needs any rule within low; a medium one needs none.
    const change = { mode: 'execute' as const };
    expect(named({ ...change, blast_radius: 'low' }, rule('execute', 'medium'))).toBe(true);
    expect(named({ ...change, blast_radius: 'low' }, rule('execute', 'low'))).toBe(false);
    expect(named({ ...change, blast_radius: 'medium' })).toBe(false);
  });

  it('holds a change only to its declared blast radius: unmatched is medium', () => {
    const change = { mode: 'execute' as const, template: 'systemctl restart app' };
    const ops = [
      op('medium', { ...change, blast_radius: 'medium' }),
      op('low', { ...change, blast_radius: 'low' }),
      op('low-param', { ...change, template: 'restart {a}', blast_radius: 'low' }),
    ];
    expect(transport([]).unusableOperations(ops)).toEqual(['low', 'low-param']);
  });

  it('says exactly what a call to a fixed command meets', async () => {
    const table = [observeLow('^df$'), { ...observeLow('^reboot'), mode: 'execute' as const }];
    const t = transport(table);
    const ops = ['uptime', 'df', 'reboot', 'df && reboot', '-la'].flatMap((template) =>
      (['observe', 'execute'] as const).flatMap((mode) =>
        (['low', 'medium', 'high'] as const).map((blast_radius) =>
          op(`${mode}-${blast_radius}-${template}`, { template, mode, blast_radius }),
        ),
      ),
    );
    const named = new Set(t.unusableOperations(ops));
    for (const operation of ops) {
      const outcome = await t.invoke(operation, {}, ctx).then(
        () => 'ran',
        (err: unknown) => (err instanceof SshCommandRejectedError ? 'refused' : 'failed'),
      );
      expect([operation.name, outcome]).toEqual([
        operation.name,
        named.has(operation.name) ? 'refused' : 'ran',
      ]);
    }
    expect(named.size).toBeGreaterThan(0);
    expect(named.size).toBeLessThan(ops.length);
  });
});

describe('sshFailureOutcomeUnknown', () => {
  const exit255 = (sshClientLog: string | undefined, stderr = '') =>
    Object.assign(new Error('Command failed: ssh'), {
      code: 255,
      stderr,
      ...(sshClientLog !== undefined ? { sshClientLog } : {}),
    });

  it.each([
    ['ssh: Could not resolve hostname router-a: Name or service not known\n'],
    ['ssh: connect to host 198.51.100.10 port 22: Connection refused\n'],
    ['ssh: connect to host 198.51.100.10 port 22: Connection timed out\n'],
    [
      'Host key for [198.51.100.10]:22 has changed and you have requested strict checking.\nHost key verification failed.\n',
    ],
    [
      "Warning: Permanently added '198.51.100.10' (ED25519) to the list of known hosts.\nadmin@198.51.100.10: Permission denied (publickey).\n",
    ],
    ['root@127.0.0.1: Permission denied (publickey,keyboard-interactive).\n'],
    [
      'kex_exchange_identification: read: Connection reset by peer\nConnection reset by 198.51.100.10 port 22\n',
    ],
    [
      'Connection timed out during banner exchange\nConnection to 198.51.100.10 port 22 timed out\n',
    ],
    ['Unable to negotiate with 198.51.100.10 port 22: no matching host key type found.\n'],
    ['Bad owner or permissions on /root/.ssh/config\n'],
  ])('a session that never started ran nothing — client log %j', (log) => {
    expect(sshFailureOutcomeUnknown(exit255(log))).toBe(false);
  });

  it.each([
    // A session that dropped mid-command: ssh says so on stderr, not in its log.
    ['', 'Connection to 198.51.100.10 closed by remote host.\n'],
    ['client_loop: send disconnect: Broken pipe\n', ''],
    ['Timeout, server 198.51.100.10 not responding.\n', ''],
    // The same generic words end a session that dropped mid-command.
    ['Connection closed by 198.51.100.10 port 22\n', ''],
    ['Connection reset by 198.51.100.10 port 22\n', ''],
    // The remote command's own output that looks like ssh's never-started words: it is on stderr,
    // never in ssh's log (review of #586: a Rust program's `io::Error`, a nested ssh).
    ['', 'Error: Permission denied (os error 13)\nConnection reset by 198.51.100.10 port 22\n'],
    ['', 'root@x: Permission denied (publickey).\n'],
    ['', 'ssh: connect to host inner port 22: Connection refused\n'],
    // A remote command that exits 255 with no word from ssh.
    ['', ''],
  ])('a session that may have run its command — client log %j, stderr %j', (log, stderr) => {
    expect(sshFailureOutcomeUnknown(exit255(log, stderr))).toBe(true);
  });

  it('a lookalike line only counts whole: a near miss in the log reads as may-have-run', () => {
    expect(sshFailureOutcomeUnknown(exit255('Error: Permission denied (os error 13)\n'))).toBe(
      true,
    );
  });

  it('without a client log, ssh cannot be told from the remote command: outcome unknown', () => {
    expect(
      sshFailureOutcomeUnknown(
        exit255(undefined, 'ssh: connect to host 198.51.100.10 port 22: Connection refused\n'),
      ),
    ).toBe(true);
  });

  it("an exit code other than 255 is the command's own answer; a missing ssh binary ran nothing", () => {
    expect(
      sshFailureOutcomeUnknown(Object.assign(new Error('x'), { code: 1, stderr: 'no such file' })),
    ).toBe(false);
    expect(
      sshFailureOutcomeUnknown(
        Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT', syscall: 'spawn ssh' }),
      ),
    ).toBe(false);
  });

  it.each([
    [
      'output past the limit (#501 P2-2)',
      Object.assign(new Error('maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
    ],
    ['killed by a signal', Object.assign(new Error('killed'), { code: null, signal: 'SIGKILL' })],
    ['an error nobody recognises', new Error('something else')],
  ])('a command stopped before it answered is outcome unknown: %s', (_label, err) => {
    expect(sshFailureOutcomeUnknown(err)).toBe(true);
  });

  const operation: Operation = {
    name: 'run_command',
    binding: { kind: 'ssh', command_pattern: '.*' },
    params_schema: {},
    mode: 'execute',
    blast_radius: 'high',
    reversibility: false,
    auto_approvable: false,
    await_decision: true,
    reads: [],
    writes: [],
  };

  function transportFailingWith(err: Error) {
    return new SshTransport({
      target: { host: '198.51.100.10', user: 'admin' },
      policyTable: POLICY_TABLE,
      execImpl: vi.fn(async () => {
        throw err;
      }),
    });
  }

  it('the transport reports a session dropped mid-command as outcome unknown', async () => {
    const failure = transportFailingWith(
      exit255('', 'Connection to 198.51.100.10 closed by remote host.\n'),
    ).invoke(operation, { command: 'ip address set ether1 address=192.0.2.9/24' }, {});
    await expect(failure).rejects.toBeInstanceOf(TransportOutcomeUnknownError);
    await expect(failure).rejects.toThrow(
      /failed after the command may have started: .*closed by remote host\. \(exit 255\) — it may have partially or fully run/,
    );
  });

  it('the transport reports a session that never started, or a command that answered, as a plain failure', async () => {
    for (const err of [
      exit255('ssh: connect to host 198.51.100.10 port 22: Connection refused\n'),
      Object.assign(new Error('Command failed: ssh'), { code: 1, stderr: 'bad command\n' }),
      Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT', syscall: 'spawn ssh' }),
    ]) {
      const failure = transportFailingWith(err).invoke(operation, { command: 'show x' }, {});
      await expect(failure).rejects.toBeInstanceOf(TransportInvokeError);
      await expect(failure).rejects.not.toBeInstanceOf(TransportOutcomeUnknownError);
    }
  });

  it('the transport reports output past the limit as outcome unknown, naming why (#501 P2-2)', async () => {
    const failure = transportFailingWith(
      Object.assign(new Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        stderr: '',
      }),
    ).invoke(operation, { command: 'cat /var/log/huge.log' }, {});
    await expect(failure).rejects.toBeInstanceOf(TransportOutcomeUnknownError);
    await expect(failure).rejects.toThrow(
      /was stopped before it answered \(its output passed the limit and the gate stopped it\)/,
    );
  });
});

// Legacy 287: the default exec gives ssh a private log file (`-E`) and reads it back on failure.
// A stand-in `ssh` on PATH plays the client: it writes its own words to the `-E` file and the
// "remote" words to stderr, so the plumbing is exercised without an ssh server.
describe('SshTransport default exec: the ssh client log (legacy 287)', () => {
  let fakeBinDir: string;
  let originalPath: string | undefined;
  const operation: Operation = {
    name: 'run_command',
    binding: { kind: 'ssh', command_pattern: '.*' },
    params_schema: {},
    mode: 'execute',
    blast_radius: 'high',
    reversibility: false,
    auto_approvable: false,
    await_decision: true,
    reads: [],
    writes: [],
  };

  beforeAll(() => {
    fakeBinDir = mkdtempSync(join(tmpdir(), 'nt-fake-ssh-'));
    const script = join(fakeBinDir, 'ssh');
    writeFileSync(
      script,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = args[args.indexOf('-E') + 1];
const command = args[args.length - 1];
fs.writeFileSync(${JSON.stringify(join(fakeBinDir, 'last-log-path'))}, log);
if (command === 'auth-fails') {
  fs.appendFileSync(log, 'admin@router-a: Permission denied (publickey).\\n');
  process.exit(255);
}
if (command === 'drops') {
  process.stdout.write('started\\n');
  process.stderr.write('Connection to router-a closed by remote host.\\n');
  process.exit(255);
}
if (command === 'lookalike') {
  process.stderr.write('admin@router-a: Permission denied (publickey).\\n');
  process.exit(255);
}
process.stdout.write('ok\\n');
`,
    );
    chmodSync(script, 0o755);
    originalPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}:${originalPath ?? ''}`;
  });

  afterAll(() => {
    process.env.PATH = originalPath;
    rmSync(fakeBinDir, { recursive: true, force: true });
  });

  const transport = () =>
    new SshTransport({ target: { host: 'router-a', user: 'admin' }, policyTable: POLICY_TABLE });

  async function failureOf(command: string): Promise<Error> {
    const thrown = await transport()
      .invoke(operation, { command }, {})
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    if (!(thrown instanceof Error)) throw new Error('expected the call to fail');
    return thrown;
  }

  it("reads a never-started session from ssh's own log: a plain failure", async () => {
    const err = await failureOf('auth-fails');
    expect(err).toBeInstanceOf(TransportInvokeError);
    expect(err).not.toBeInstanceOf(TransportOutcomeUnknownError);
    expect(err.message).toContain(
      'ssh client: untrusted: admin@router-a: Permission denied (publickey). (exit 255)',
    );
  });

  it('a session that dropped, or a remote command that only looks like ssh, is outcome unknown', async () => {
    for (const command of ['drops', 'lookalike']) {
      const err = await failureOf(command);
      expect(err).toBeInstanceOf(TransportOutcomeUnknownError);
    }
  });

  it('removes its log file either way', async () => {
    await failureOf('auth-fails');
    const failedLog = readFileSync(join(fakeBinDir, 'last-log-path'), 'utf8');
    await transport().invoke(operation, { command: 'show version' }, {});
    const okLog = readFileSync(join(fakeBinDir, 'last-log-path'), 'utf8');
    for (const logPath of [failedLog, okLog]) {
      const dir = logPath.slice(0, logPath.lastIndexOf('/'));
      expect(readdirSync(tmpdir())).not.toContain(dir.slice(dir.lastIndexOf('/') + 1));
    }
  });
});

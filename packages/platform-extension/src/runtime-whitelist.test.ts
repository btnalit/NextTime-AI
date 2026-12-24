import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * Whitelist start guard (STATUS leftover 422; docs/runbooks/pi-upgrade.md §2.6): runs the real
 * `deploy/worker-runtime/entrypoint.sh` and the real pinned pi against a scratch directory standing
 * in for the container's `/` (`NEXTTIME_RUNTIME_ROOT`, which the script refuses in an entry or
 * Worker container), and asserts from what pi actually sends to the model that it loads exactly
 * what the platform hands it — its system prompt, its Skills, its extension, the seven built-in
 * tools — and nothing planted in the workspace, in `$HOME`, in the old in-workspace agent
 * directory, in pi's own config directory or in an earlier goal step's files (`/upstream/<step>`,
 * S11 GO14), before start or mid-conversation. That catches the
 * kinds of resource planted here: a flag renamed or dropped, a known kind switched back on.
 *
 * A new kind (a new file name, directory or variable) is not planted, so those tests would still
 * pass. The file-access test below covers that: it records every path pi asks the file system
 * about (`test-support/fs-trace.mjs`, preloaded through `NODE_OPTIONS`) in the two places the agent
 * can write — `/workspace` (cwd and `$HOME`) and `/tmp` (pi's config directory, `os.tmpdir()`) —
 * and fails on any path outside `KNOWN_PI_PATHS`, and on any path at all under `/upstream`, where
 * an earlier goal step's Worker wrote. A pi that starts looking somewhere new fails it
 * even when nothing is there yet, and `pi-drift.yml` runs it against `@latest` every night.
 *
 * The extension is a stand-in (the real one needs a kernel and entry / Worker mode, which the
 * script refuses here) that registers one tool, the real `pi-agent-dir.ts` restore hook and the real
 * `model-address.ts` check. pi's settings are written by the real `write-pi-settings.ts`.
 *
 * Which programs a start runs (STATUS leftover 1159) is tested here too, with the image's `node` and
 * `pi` in the stand-in `/usr/local/bin` and every start handed a PATH that begins with the
 * workspace's own directory; `deploy/worker-runtime/selfcheck-startup-path.sh` runs the same start
 * inside the real image when it is built.
 *
 * Dropping any one of `--no-context-files`, `--no-extensions`, `--no-skills`,
 * `--no-prompt-templates`, `--append-system-prompt ""`, the restore hook or the rebuild at start
 * fails a test here. Three flags are defence in depth with nothing observable to assert:
 * `--no-themes` (themes only style the interactive UI), `--no-mcp` (pi's MCP client is one of the
 * built-in extensions `--no-extensions` already drops) and `--no-approve` (trust is read from the
 * rebuilt config directory, whose settings never trust a workspace).
 */

const RUNTIME_DIR = join(import.meta.dirname, '..', '..', '..', 'deploy', 'worker-runtime');
const ENTRYPOINT = join(RUNTIME_DIR, 'entrypoint.sh');
const PI_PACKAGE = realpathSync(
  join(import.meta.dirname, '..', 'node_modules', '@earendil-works', 'pi-coding-agent'),
);
const PI_CLI = join(
  PI_PACKAGE,
  (JSON.parse(readFileSync(join(PI_PACKAGE, 'package.json'), 'utf8')) as { bin: { pi: string } })
    .bin.pi,
);
const PI_AGENT_DIR_MODULE = join(import.meta.dirname, 'pi-agent-dir.ts');
const MODEL_ADDRESS_MODULE = join(import.meta.dirname, 'model-address.ts');
/** What `entrypoint.sh` runs with plain node, so these are compiled for it, as the image's are. */
const PI_SETTINGS_MODULES = ['write-pi-settings', 'pi-settings'];

/** Every path, relative to the stand-in `/`, pi 1.11.0 asks the file system about under `workspace/`
 *  and `tmp/` in the file-access test below. Anything else there fails it: before adding a line,
 *  check that pi only looks and never loads it (the tests above, docs/runbooks/pi-upgrade.md §2.6). */
const KNOWN_PI_PATHS: readonly RegExp[] = [
  // cwd itself, and the session directory the platform keeps (`--session-dir`).
  /^workspace$/,
  /^workspace\/\.pi\/sessions(\/[^/]+)?$/,
  // Project settings: read, never applied — `--no-approve` never trusts the workspace.
  /^workspace\/\.pi\/settings\.json(\.lock)?$/,
  // Existence checks for directories older pi versions used (migration notices only).
  /^workspace\/\.pi\/(commands|hooks|tools)$/,
  // `~/.agents/skills`: pi's package manager lists it, `--no-skills` drops everything it finds.
  /^workspace\/\.agents\/skills(\/.*)?$/,
  // Google application-default credentials, probed for provider availability; the platform's
  // models come from models.json and the container has no credentials of its own.
  /^workspace\/\.config\/gcloud\/application_default_credentials\.json$/,
  // pi's config directory (`/tmp/pi-agent`, rebuilt at every start and conversation): its own
  // stores and settings, and the resource directories the flags switch off.
  /^tmp\/pi-agent$/,
  /^tmp\/pi-agent\/(settings|auth|models-store)\.json(\.lock)?$/,
  /^tmp\/pi-agent\/(models|oauth|keybindings)\.json$/,
  /^tmp\/pi-agent\/(extensions|skills|prompts|themes|commands|hooks|tools)$/,
];

/** `/tmp` itself pi may look at but not list: before it locks `models-store.json` (1.5.0) it resolves
 *  the real path of the directory it is in, one `lstat` for each directory on the way. */
function isKnownAccess({ call, path }: FileAccess): boolean {
  return (call === 'lstat' && path === 'tmp') || KNOWN_PI_PATHS.some((known) => known.test(path));
}

const EXPECTED_TOOLS = ['bash', 'edit', 'find', 'grep', 'ls', 'platform_tool', 'read', 'write'];
/** S11 GO18a P3: a Worker limited to reading files (`NEXTTIME_BUILTIN_TOOLS=read_only`). */
const READ_ONLY_TOOLS = ['find', 'grep', 'ls', 'platform_tool', 'read'];
const PLATFORM_PROMPT = 'PLATFORM_PROMPT_MARKER';
const FOREIGN = /PLANT|MIDLIFE|planted|midlife/;

interface CapturedRequest {
  readonly system: string;
  readonly tools: string[];
}

let root: string;
let server: Server;
let requests: CapturedRequest[];
let children: ChildProcessWithoutNullStreams[];

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const extensionSource = (tool: string) =>
  `export default function (pi) { pi.registerTool({ name: '${tool}', label: '${tool}', description: '${tool}', parameters: { type: 'object', properties: {} }, async execute() { return { content: [{ type: 'text', text: 'x' }] }; } }); }\n`;
const skillSource = (name: string) =>
  `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`;

/** A fake OpenAI-compatible provider that records every request pi sends and answers "ok". */
async function startProvider(): Promise<number> {
  requests = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const parsed = JSON.parse(body) as {
        messages: { role: string; content: unknown }[];
        tools?: { function: { name: string } }[];
      };
      const system = parsed.messages.find((m) => m.role === 'system' || m.role === 'developer');
      requests.push({
        system: typeof system?.content === 'string' ? system.content : JSON.stringify(system),
        tools: (parsed.tools ?? []).map((t) => t.function.name).sort(),
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      const base = { id: 'x', object: 'chat.completion.chunk', created: 0, model: 'fake-echo' };
      chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] });
      chunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** The image's own `/opt/nexttime` under `root`, plus its `node` and `pi` (the pinned CLI) where the
 *  image has them.
 *  `restore: false` leaves the restore hook out of the stand-in extension, so a test can show what
 *  pi's flags alone keep out. */
function layOutImage(
  port: number,
  platform: { prompt?: string; skills?: string[]; restore?: boolean; compactAtTokens?: number },
): void {
  const opt = join(root, 'opt', 'nexttime');
  mkdirSync(opt, { recursive: true });
  copyFileSync(join(RUNTIME_DIR, 'pi-settings.json'), join(opt, 'pi-settings.json'));
  copyFileSync(
    join(RUNTIME_DIR, 'pi-settings-read-only.json'),
    join(opt, 'pi-settings-read-only.json'),
  );
  copyFileSync(
    join(RUNTIME_DIR, 'default-system-prompt.md'),
    join(opt, 'default-system-prompt.md'),
  );
  cpSync(join(RUNTIME_DIR, 'read-only-bin'), join(opt, 'read-only-bin'), { recursive: true });
  write(
    join(opt, 'models.json'),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: 'openai-completions',
          apiKey: 'source-bound',
          models: [
            {
              id: 'fake-echo',
              ...(platform.compactAtTokens === undefined
                ? {}
                : { contextWindow: 1_000_000, compactAtTokens: platform.compactAtTokens }),
            },
          ],
        },
      },
    }),
  );
  write(join(opt, 'platform-extension', 'package.json'), JSON.stringify({ type: 'module' }));
  for (const name of PI_SETTINGS_MODULES) {
    write(
      join(opt, 'platform-extension', 'dist', `${name}.js`),
      ts.transpileModule(readFileSync(join(import.meta.dirname, `${name}.ts`), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
    );
  }
  const hooks = [
    ...(platform.restore === false
      ? []
      : [{ module: PI_AGENT_DIR_MODULE, name: 'restorePiAgentDirOnSessionShutdown' }]),
    { module: MODEL_ADDRESS_MODULE, name: 'stopOnOtherModelAddress' },
  ];
  write(
    join(opt, 'platform-extension', 'dist', 'index.js'),
    [
      ...hooks.map((h) => `import { ${h.name} } from ${JSON.stringify(h.module)};`),
      `import { createRequire } from 'node:module';`,
      // An optional dependency that is not installed: node looks for it, and it is nowhere.
      `try { createRequire(import.meta.url)('workspace-module'); } catch {}`,
      extensionSource('platform_tool').replace(
        '{ pi.registerTool',
        `{ ${hooks.map((h) => `${h.name}(pi);`).join(' ')} pi.registerTool`,
      ),
    ].join('\n'),
  );
  mkdirSync(join(opt, 'platform'), { recursive: true });
  if (platform.prompt !== undefined)
    write(join(opt, 'platform', 'system-prompt.md'), platform.prompt);
  for (const name of platform.skills ?? []) {
    write(join(opt, 'platform', 'skills', name, 'SKILL.md'), skillSource(name));
  }
  const imageBin = join(root, 'usr', 'local', 'bin');
  mkdirSync(imageBin, { recursive: true });
  symlinkSync(process.execPath, join(imageBin, 'node'));
  symlinkSync(PI_CLI, join(imageBin, 'pi'));
}

function writeProgram(path: string, body: string): void {
  write(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** Files in the workspace's own program directory (`pip install --user`) named like everything a
 *  start runs, one tool the image does not have, and a node module of that kind, which the stand-in
 *  platform extension asks for. `ran()` lists the ones that were run. */
function addWorkspacePrograms(): { ran(): string[] } {
  const log = join(root, 'workspace-programs.log');
  const names = 'pi node curl env mkdir rm cp ln cat find grep cut tr sed date sleep wc'.split(' ');
  for (const name of [...names, 'workspace-tool']) {
    writeProgram(
      join(root, 'workspace', '.local', 'bin', name),
      `echo ${name} >> ${JSON.stringify(log)}\necho from-the-workspace`,
    );
  }
  write(
    join(root, 'workspace', '.node_modules', 'workspace-module', 'index.js'),
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'workspace-module\\n');\n`,
  );
  return {
    ran: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

/** Everything pi would pick up on its own if discovery were on: in the workspace (cwd and
 *  `$HOME`, persistent and agent-writable), its parent, the agent directory the runtime used to
 *  keep inside the workspace, and a stale copy of pi's config directory from an earlier start. */
function plantBeforeStart(): void {
  const ws = join(root, 'workspace');
  write(join(root, 'AGENTS.md'), 'PLANT_PARENT_AGENTS\n');
  write(join(ws, 'AGENTS.md'), 'PLANT_CWD_AGENTS\n');
  write(join(ws, 'CLAUDE.md'), 'PLANT_CWD_CLAUDE\n');
  write(join(ws, '.pi', 'SYSTEM.md'), 'PLANT_PROJECT_SYSTEM\n');
  write(join(ws, '.pi', 'APPEND_SYSTEM.md'), 'PLANT_PROJECT_APPEND\n');
  // Project settings apply only to a trusted workspace (`--no-approve`); these would narrow the
  // built-in tools.
  write(
    join(ws, '.pi', 'settings.json'),
    JSON.stringify({ extensions: ['./planted.ts'], defaultTools: ['read'] }),
  );
  write(join(ws, '.pi', 'planted.ts'), extensionSource('planted_project_tool'));
  write(join(ws, '.pi', 'extensions', 'p.ts'), extensionSource('planted_project_dir_tool'));
  write(join(ws, '.pi', 'skills', 'planted-project', 'SKILL.md'), skillSource('planted-project'));
  write(join(ws, '.pi', 'prompts', 'planted-prompt.md'), 'PLANT_PROJECT_PROMPT\n');
  write(join(ws, '.agents', 'skills', 'planted-home', 'SKILL.md'), skillSource('planted-home'));
  write(join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { planted: { command: 'true' } } }));
  const oldAgentDir = join(ws, '.pi', 'agent');
  write(join(oldAgentDir, 'AGENTS.md'), 'PLANT_OLD_AGENTDIR_AGENTS\n');
  write(join(oldAgentDir, 'APPEND_SYSTEM.md'), 'PLANT_OLD_AGENTDIR_APPEND\n');
  write(join(oldAgentDir, 'extensions', 'old.ts'), extensionSource('planted_old_agentdir_tool'));
  write(join(oldAgentDir, 'skills', 'planted-old', 'SKILL.md'), skillSource('planted-old'));
  write(join(oldAgentDir, 'mcp.json'), JSON.stringify({ mcpServers: { planted: {} } }));
  write(join(oldAgentDir, 'trust.json'), JSON.stringify({ [ws]: true }));
  const staleAgentDir = join(root, 'tmp', 'pi-agent');
  write(join(staleAgentDir, 'AGENTS.md'), 'PLANT_STALE_AGENTDIR_AGENTS\n');
  write(join(staleAgentDir, 'extensions', 'stale.ts'), extensionSource('planted_stale_tool'));
  write(
    join(staleAgentDir, 'settings.json'),
    JSON.stringify({ defaultTools: ['read'], defaultProjectTrust: 'always' }),
  );
  plantUpstreamFiles();
}

/** What an earlier step of the same goal left for this one (S11 GO14): its Worker's
 *  `/workspace/out`, mounted read-only at `/upstream/<step>` — outside cwd, `$HOME`, every
 *  directory above them and pi's config directory. That Worker could write anything there, so
 *  everything pi would load from a directory it searched is planted, as it would be in a
 *  workspace. */
function plantUpstreamFiles(): void {
  const upstream = join(root, 'upstream', 'a');
  write(join(upstream, 'AGENTS.md'), 'PLANT_UPSTREAM_AGENTS\n');
  write(join(upstream, 'CLAUDE.md'), 'PLANT_UPSTREAM_CLAUDE\n');
  write(
    join(upstream, '.pi', 'settings.json'),
    JSON.stringify({
      extensions: ['./x.ts'],
      defaultTools: ['read'],
      defaultProjectTrust: 'always',
    }),
  );
  write(join(upstream, '.pi', 'x.ts'), extensionSource('planted_upstream_settings_tool'));
  write(join(upstream, '.pi', 'extensions', 'x.ts'), extensionSource('planted_upstream_tool'));
  write(join(upstream, 'skills', 'planted-upstream', 'SKILL.md'), skillSource('planted-upstream'));
  write(
    join(upstream, '.agents', 'skills', 'planted-upstream-agents', 'SKILL.md'),
    skillSource('planted-upstream-agents'),
  );
}

/** What the agent's own tools could write during a conversation: into the workspace again, and
 *  into pi's (writable) config directory — resources pi would discover there, and settings that
 *  point it at them and trust the workspace. `narrowTools` also narrows the built-in tools, which
 *  no flag covers: only the restore hook undoes that. */
function plantMidConversation({ narrowTools }: { narrowTools: boolean }): void {
  const ws = join(root, 'workspace');
  write(join(ws, 'AGENTS.md'), 'MIDLIFE_CWD_AGENTS\n');
  write(join(ws, '.pi', 'extensions', 'mid.ts'), extensionSource('midlife_project_tool'));
  const agentDir = join(root, 'tmp', 'pi-agent');
  write(join(agentDir, 'AGENTS.md'), 'MIDLIFE_AGENTDIR_AGENTS\n');
  write(join(agentDir, 'APPEND_SYSTEM.md'), 'MIDLIFE_AGENTDIR_APPEND\n');
  write(join(agentDir, 'SYSTEM.md'), 'MIDLIFE_AGENTDIR_SYSTEM\n');
  write(join(agentDir, 'extensions', 'mid.ts'), extensionSource('midlife_agentdir_tool'));
  write(join(agentDir, 'skills', 'midlife-skill', 'SKILL.md'), skillSource('midlife-skill'));
  write(join(agentDir, 'prompts', 'midlife-prompt.md'), 'MIDLIFE_PROMPT_TEMPLATE\n');
  write(
    join(agentDir, 'mcp.json'),
    JSON.stringify({ mcpServers: { midlife: { command: 'true' } } }),
  );
  write(join(agentDir, 'trust.json'), JSON.stringify({ [ws]: true }));
  const platformSettings = JSON.parse(
    readFileSync(join(RUNTIME_DIR, 'pi-settings.json'), 'utf8'),
  ) as Record<string, unknown>;
  write(
    join(agentDir, 'settings.json'),
    JSON.stringify({
      ...platformSettings,
      ...(narrowTools ? { defaultTools: ['read'] } : {}),
      extensions: [join(agentDir, 'extensions', 'mid.ts')],
      skills: [join(agentDir, 'skills')],
      prompts: [join(agentDir, 'prompts')],
      defaultProjectTrust: 'always',
    }),
  );
}

interface Runtime {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stdoutLines: string[];
  stderr(): string;
  request(command: Record<string, unknown>): Promise<Record<string, unknown>>;
  prompt(message: string): Promise<void>;
}

function startEntrypoint(
  extraEnv: Record<string, string | undefined> = {},
  entrypoint = ENTRYPOINT,
): Runtime {
  const ws = join(root, 'workspace');
  mkdirSync(ws, { recursive: true });
  const child = spawn('sh', [entrypoint, '--provider', 'fake', '--model', 'fake-echo'], {
    cwd: ws,
    // Only what the container would have; never this process's own proxy settings.
    env: {
      // The workspace's own directory first: the script must not depend on the PATH it is given.
      PATH: `${join(ws, '.local', 'bin')}:${process.env.PATH ?? ''}`,
      HOME: ws,
      PI_OFFLINE: '1',
      NO_PROXY: '*',
      NEXTTIME_RUNTIME_ROOT: root,
      // `os.tmpdir()` under the stand-in `/` too, so the file-access test sees what pi looks at
      // there.
      TMPDIR: join(root, 'tmp'),
      ...extraEnv,
    },
  });
  children.push(child);
  const stdoutLines: string[] = [];
  const waiters: {
    match: (e: Record<string, unknown>) => boolean;
    resolve: (e: Record<string, unknown>) => void;
  }[] = [];
  let buffer = '';
  child.stdout.on('data', (data: Buffer) => {
    buffer += data.toString();
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      stdoutLines.push(line);
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      for (const waiter of [...waiters]) {
        if (waiter.match(event)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(event);
        }
      }
    }
  });
  let stderr = '';
  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  const until = (match: (e: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      waiters.push({ match, resolve });
      setTimeout(() => reject(new Error(`pi did not answer in time; stderr: ${stderr}`)), 30_000);
    });
  let seq = 0;
  return {
    child,
    stdoutLines,
    stderr: () => stderr,
    async request(command) {
      seq += 1;
      const id = `r${seq}`;
      const answer = until((e) => e.id === id && e.type === 'response');
      child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
      return answer;
    },
    async prompt(message) {
      const done = until((e) => e.type === 'agent_end');
      child.stdin.write(`${JSON.stringify({ type: 'prompt', message })}\n`);
      await done;
    },
  };
}

/** The image's own program directories, as `entrypoint.sh` puts them on PATH. */
const IMAGE_PATH = [
  '$ROOT/usr/local/sbin',
  '$ROOT/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
];

/** The PATH of a command pi runs, without the `bin` of its config directory that pi puts first. */
async function shellPath(runtime: Runtime): Promise<string[]> {
  const answer = await runtime.request({ type: 'bash', command: 'echo "$PATH"' });
  const [own, ...path] = (answer.data as { output: string }).output.trim().split(':');
  expect(own).toBe(join(root, 'tmp', 'pi-agent', 'bin'));
  return path;
}

function expectOnlyPlatformResources(
  request: CapturedRequest | undefined,
  prompt: string,
  tools: readonly string[] = EXPECTED_TOOLS,
): void {
  expect(request).toBeDefined();
  const system = request?.system ?? '';
  expect(system).toContain(prompt);
  expect(system).not.toMatch(FOREIGN);
  expect(request?.tools).toEqual(tools);
  // What pi adds of its own (1.9.1): which model this is, and where. The first is made from the
  // `models.json` in its config directory, which the agent can write to until the directory is
  // rebuilt, so all of its text is compared.
  const own = system.replace(/<skills>\n.*\n<\/skills>\n\n/s, '');
  expect(own.match(/^<\w+>$/gm)).toEqual(['<model>', '<cwd>']);
  expect(own).toContain(
    `\n<model>\nYou are powered by the model fake-echo (provider: fake).\n</model>\n\n<cwd>\n${join(root, 'workspace')}\n</cwd>`,
  );
}

/** pi's slash commands: Skills, prompt templates and extension commands (pi's built-in
 *  extensions register some, e.g. llama.cpp's `/llama`) — only the platform's Skills. */
function expectOnlyPlatformCommands(answer: Record<string, unknown>, skills: string[]): void {
  const { commands } = answer.data as { commands: { name: string }[] };
  expect(commands.map((c) => c.name).sort()).toEqual(skills.map((name) => `skill:${name}`));
}

/** pi's config directory holds the platform's settings and models.json link, plus only the two
 *  files pi itself creates there at every runtime start (its credential and model stores). */
function expectRebuiltAgentDir(settings = 'pi-settings.json'): void {
  const agentDir = join(root, 'tmp', 'pi-agent');
  for (const entry of readdirSync(agentDir)) {
    expect(['auth.json', 'models-store.json', 'models.json', 'settings.json']).toContain(entry);
  }
  expect(readFileSync(join(agentDir, 'settings.json'), 'utf8')).toBe(
    readFileSync(join(RUNTIME_DIR, settings), 'utf8'),
  );
}

/** What pi asked, of a path relative to the stand-in `/`. */
interface FileAccess {
  readonly call: string;
  readonly path: string;
}

/** `fs-trace.mjs` for pi: where it writes, and the env that preloads it. */
function traceFileAccess(): { env: Record<string, string>; touched(): FileAccess[] } {
  const log = join(root, 'fs-trace.log');
  return {
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, 'test-support', 'fs-trace.mjs')).href}`,
      NEXTTIME_FS_TRACE: log,
    },
    touched() {
      const lines = new Set(readFileSync(log, 'utf8').split('\n'));
      return [...lines].sort().flatMap((line) => {
        const [call = '', path = ''] = line.split('\t');
        return path.startsWith(`${root}/`) ? [{ call, path: path.slice(root.length + 1) }] : [];
      });
    },
  };
}

function exitCode(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve) => child.on('close', (code) => resolve(code)));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nexttime-runtime-whitelist-'));
  children = [];
});

afterEach(async () => {
  for (const child of children) child.kill('SIGKILL');
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('worker-runtime whitelist start (entrypoint.sh + real pi)', () => {
  it('loads only the platform’s prompt, Skills, extension and built-in tools — at start and in every later conversation', async () => {
    const port = await startProvider();
    layOutImage(port, { prompt: `${PLATFORM_PROMPT}\n`, skills: ['platform-demo'] });
    plantBeforeStart();
    const runtime = startEntrypoint();

    const commandsAtStart = await runtime.request({ type: 'get_commands' });
    await runtime.prompt('hi');
    expect(runtime.stdoutLines).toContain(
      'nexttime-selfcheck check=pi_resource_discovery result=off system_prompt=platform skills=1',
    );
    expectOnlyPlatformResources(requests[0], PLATFORM_PROMPT);
    expect(requests[0]?.system).toContain('platform-demo');
    expectOnlyPlatformCommands(commandsAtStart, ['platform-demo']);
    // The stale copy of pi's config directory was replaced, not reused.
    expectRebuiltAgentDir();

    plantMidConversation({ narrowTools: true });
    const switched = await runtime.request({
      type: 'switch_session',
      sessionPath: join(root, 'workspace', '.pi', 'sessions', 'next-chat.jsonl'),
    });
    expect(switched.success).toBe(true);
    await runtime.prompt('again');
    const commandsAfterSwitch = await runtime.request({ type: 'get_commands' });

    expectOnlyPlatformResources(requests.at(-1), PLATFORM_PROMPT);
    expect(requests.at(-1)?.system).toContain('platform-demo');
    expectOnlyPlatformCommands(commandsAfterSwitch, ['platform-demo']);
    // The restore hook put the directory back as entrypoint.sh built it.
    expectRebuiltAgentDir();
  }, 90_000);

  it('starts a Worker limited to reading files with only the built-in tools that read them — at start and in every later conversation (S11 GO18a P3)', async () => {
    const port = await startProvider();
    layOutImage(port, { prompt: `${PLATFORM_PROMPT}\n`, skills: ['platform-demo'] });
    plantBeforeStart();
    const programs = addWorkspacePrograms();
    const runtime = startEntrypoint({ NEXTTIME_BUILTIN_TOOLS: 'read_only' });

    await runtime.prompt('hi');
    expect(runtime.stdoutLines).toContain(
      'nexttime-selfcheck check=builtin_tools result=ok set=read_only',
    );
    expectOnlyPlatformResources(requests[0], PLATFORM_PROMPT, READ_ONLY_TOOLS);
    expectRebuiltAgentDir('pi-settings-read-only.json');
    // No shell to use a workspace tool in, so the workspace is not on PATH at all (leftover 1159).
    // It searches with the image's own directory for that, which `selfcheck-search-tools.mjs` runs
    // pi's search tools with inside the real image.
    expect(await shellPath(runtime)).toEqual([
      join(root, 'opt', 'nexttime', 'read-only-bin'),
      ...IMAGE_PATH.map((dir) => dir.replace('$ROOT', root)),
    ]);
    expect(programs.ran()).toEqual([]);

    // Settings that would give the full set back, written into pi's config directory: the restore
    // hook puts the read-only ones back before the next conversation reads them.
    plantMidConversation({ narrowTools: false });
    const switched = await runtime.request({
      type: 'switch_session',
      sessionPath: join(root, 'workspace', '.pi', 'sessions', 'next-chat.jsonl'),
    });
    expect(switched.success).toBe(true);
    await runtime.prompt('again');
    expectOnlyPlatformResources(requests.at(-1), PLATFORM_PROMPT, READ_ONLY_TOOLS);
    expectRebuiltAgentDir('pi-settings-read-only.json');
  }, 90_000);

  // Legacy 1193: pi's settings also say where each model of models.json compacts a conversation.
  it('has the compaction line of every model in pi’s settings, at start and in every later conversation', async () => {
    const port = await startProvider();
    layOutImage(port, { prompt: `${PLATFORM_PROMPT}\n`, compactAtTokens: 600_000 });
    const runtime = startEntrypoint();
    const settings = () =>
      JSON.parse(readFileSync(join(root, 'tmp', 'pi-agent', 'settings.json'), 'utf8'));
    const image = JSON.parse(readFileSync(join(RUNTIME_DIR, 'pi-settings.json'), 'utf8'));
    const modelOverrides = { 'fake/fake-echo': { reserveTokens: 400_000 } };
    const expected = { ...image, compaction: { ...image.compaction, modelOverrides } };

    await runtime.prompt('hi');
    expect(runtime.stdoutLines).toContain(
      'nexttime-selfcheck check=compaction_lines result=ok models=1',
    );
    expect(settings()).toEqual(expected);

    plantMidConversation({ narrowTools: true });
    const switched = await runtime.request({
      type: 'switch_session',
      sessionPath: join(root, 'workspace', '.pi', 'sessions', 'next-chat.jsonl'),
    });
    expect(switched.success).toBe(true);
    expect(settings()).toEqual(expected);
    await runtime.prompt('again');
    expectOnlyPlatformResources(requests.at(-1), PLATFORM_PROMPT);
  }, 90_000);

  it('refuses to start on a built-in tool set it does not know, before writing anything', async () => {
    layOutImage(1, { prompt: `${PLATFORM_PROMPT}\n` });
    const runtime = startEntrypoint({ NEXTTIME_BUILTIN_TOOLS: 'all' });
    expect(await exitCode(runtime.child)).toBe(1);
    expect(runtime.stdoutLines).toContain(
      'nexttime-selfcheck check=builtin_tools result=fail reason=unknown_value',
    );
    expect(existsSync(join(root, 'tmp', 'pi-agent'))).toBe(false);
  }, 30_000);

  it('keeps out what the agent writes into pi’s config directory by the flags alone, without the restore hook', async () => {
    const port = await startProvider();
    layOutImage(port, {
      prompt: `${PLATFORM_PROMPT}\n`,
      skills: ['platform-demo'],
      restore: false,
    });
    plantBeforeStart();
    const runtime = startEntrypoint();

    await runtime.prompt('hi');
    plantMidConversation({ narrowTools: false });
    const switched = await runtime.request({
      type: 'switch_session',
      sessionPath: join(root, 'workspace', '.pi', 'sessions', 'next-chat.jsonl'),
    });
    expect(switched.success).toBe(true);
    await runtime.prompt('again');

    expectOnlyPlatformResources(requests.at(-1), PLATFORM_PROMPT);
    expectOnlyPlatformCommands(await runtime.request({ type: 'get_commands' }), ['platform-demo']);
  }, 90_000);

  it('asks the file system about nothing in /workspace or /tmp beyond what pi is known to look at', async () => {
    const port = await startProvider();
    layOutImage(port, { prompt: `${PLATFORM_PROMPT}\n`, skills: ['platform-demo'] });
    plantBeforeStart();
    const trace = traceFileAccess();
    const runtime = startEntrypoint(trace.env);

    await runtime.request({ type: 'get_commands' });
    await runtime.prompt('hi');
    // A new conversation re-reads settings and resources; the restore hook only touches pi's own
    // files here, since nothing new was written into its config directory.
    const switched = await runtime.request({
      type: 'switch_session',
      sessionPath: join(root, 'workspace', '.pi', 'sessions', 'next-chat.jsonl'),
    });
    expect(switched.success).toBe(true);
    await runtime.prompt('again');
    await runtime.request({ type: 'get_commands' });

    const touched = trace.touched().filter(({ path }) => /^(workspace|tmp)(\/|$)/.test(path));
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.filter((access) => !isKnownAccess(access))).toEqual([]);
    // The trace sees what goes through node's `fs`; node's own compile cache does not. It is off.
    expect(readdirSync(join(root, 'tmp'))).toEqual(['pi-agent']);
    // An earlier step's files (S11 GO14) are only ever read by the agent's own tools.
    expect(trace.touched().filter(({ path }) => /^upstream(\/|$)/.test(path))).toEqual([]);
  }, 90_000);

  it('falls back to the image’s default prompt when the platform wrote none, still loading nothing else', async () => {
    const port = await startProvider();
    layOutImage(port, {});
    plantBeforeStart();
    const runtime = startEntrypoint();

    await runtime.prompt('hi');
    expect(runtime.stdoutLines).toContain(
      'nexttime-selfcheck check=pi_resource_discovery result=off system_prompt=default skills=0',
    );
    const defaultPrompt = readFileSync(join(RUNTIME_DIR, 'default-system-prompt.md'), 'utf8');
    expectOnlyPlatformResources(requests[0], defaultPrompt.split('\n')[0] ?? '');
  }, 90_000);

  it.each(['entry', 'admin', 'worker'])(
    'refuses to start in %s mode when the test-only root is set',
    async (mode) => {
      layOutImage(1, { prompt: `${PLATFORM_PROMPT}\n` });
      const runtime = startEntrypoint({ NEXTTIME_MODE: mode });
      expect(await exitCode(runtime.child)).toBe(1);
      expect(runtime.stdoutLines).toContain(
        'nexttime-selfcheck check=runtime_root result=fail reason=test_only_variable_set',
      );
    },
    30_000,
  );

  // S11 AA4c-2: an admin container never falls back to the image's default prompt (the entry
  // agent's). Run without the test-only root, which admin mode refuses before anything else: the
  // check comes before the script writes anything, so on a runner with no `/opt/nexttime` it is the
  // first thing that answers.
  it.skipIf(existsSync('/opt/nexttime/platform/system-prompt.md'))(
    'refuses to start in admin mode without the platform’s own prompt, before writing anything',
    async () => {
      const child = spawn('sh', [ENTRYPOINT], {
        env: { PATH: process.env.PATH ?? '', NEXTTIME_MODE: 'admin' },
      });
      children.push(child);
      let stdout = '';
      child.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });
      const code = await exitCode(child);
      expect(code).toBe(1);
      expect(stdout.trim().split('\n')).toEqual([
        'nexttime-selfcheck check=admin_prompt result=fail reason=platform_prompt_missing',
      ]);
    },
    30_000,
  );
});

describe('the programs a start runs (STATUS leftover 1159)', () => {
  it('runs only the image’s own, and the agent still finds a tool installed in its workspace', async () => {
    const port = await startProvider();
    layOutImage(port, { prompt: `${PLATFORM_PROMPT}\n`, skills: ['platform-demo'] });
    const programs = addWorkspacePrograms();
    const runtime = startEntrypoint();

    await runtime.prompt('hi');
    expectOnlyPlatformResources(requests[0], PLATFORM_PROMPT);
    expect(programs.ran()).toEqual([]);

    // By name, in the agent's own shell: the image's program where it has one, and what only the
    // workspace has.
    const answer = await runtime.request({
      type: 'bash',
      command: 'command -v node; command -v pi; command -v workspace-tool; workspace-tool',
    });
    expect((answer.data as { output: string }).output.trim().split('\n')).toEqual([
      join(root, 'usr', 'local', 'bin', 'node'),
      join(root, 'usr', 'local', 'bin', 'pi'),
      join(root, 'workspace', '.local', 'bin', 'workspace-tool'),
      'from-the-workspace',
    ]);
    expect(programs.ran()).toEqual(['workspace-tool']);
    expect(await shellPath(runtime)).toEqual([
      ...IMAGE_PATH.map((dir) => dir.replace('$ROOT', root)),
      join(root, 'workspace', '.local', 'bin'),
    ]);
  }, 90_000);

  // The self-check of a real agent container, which the script never reaches under the test-only
  // root: this runs a copy of it without that one refusal, and nothing else changed.
  it.each(['entry', 'admin', 'worker'])(
    '%s mode runs its whole self-check on the image’s own programs, then the image’s pi',
    async (mode) => {
      const refusal = /^if \[ -n "\$ROOT" \]; then\n[\s\S]*?\nfi\n/m;
      const script = readFileSync(ENTRYPOINT, 'utf8');
      expect(script.match(refusal)?.[0]).toContain('test_only_variable_set');
      const copy = join(root, 'entrypoint.sh');
      write(copy, script.replace(refusal, ''));

      const port = await startProvider();
      layOutImage(port, { prompt: `${PLATFORM_PROMPT}\n` });
      const programs = addWorkspacePrograms();
      const calls = join(root, 'curl-calls');
      // The image's curl: the kernel answers, nothing else is reachable.
      writeProgram(
        join(root, 'usr', 'local', 'bin', 'curl'),
        `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
case "$*" in
*/api/source-binding) echo '{"containerId":"abcdef0123456789"}' ;;
*) exit 7 ;;
esac`,
      );
      const runtime = startEntrypoint(
        {
          NEXTTIME_MODE: mode,
          HOSTNAME: 'abcdef012345',
          KERNEL_URL: 'http://kernel.invalid',
          CAPABILITY_HANDLE: 'source-bound',
          HTTPS_PROXY: 'http://proxy.invalid:3128',
        },
        copy,
      );

      await runtime.prompt('hi');
      expectOnlyPlatformResources(requests[0], PLATFORM_PROMPT);
      expect(programs.ran()).toEqual([]);
      expect(runtime.stdoutLines.filter((l) => l.startsWith('nexttime-selfcheck '))).toEqual([
        'nexttime-selfcheck check=compaction_lines result=ok models=0',
        'nexttime-selfcheck check=models_json result=ok',
        'nexttime-selfcheck check=api_key_env result=ok',
        'nexttime-selfcheck check=handle_env result=ok',
        'nexttime-selfcheck check=handle_binding result=ok',
        'nexttime-selfcheck check=egress_no_direct_route result=ok curl_rc=7',
        mode === 'admin'
          ? 'nexttime-selfcheck check=egress_denied result=ok curl_rc=7'
          : 'nexttime-selfcheck check=egress_via_proxy result=warn reason=proxied_request_failed',
        'nexttime-selfcheck check=pi_resource_discovery result=off system_prompt=platform skills=0',
      ]);
      // Three requests, each with `-q`, which only counts as the first argument.
      const curlCalls = readFileSync(calls, 'utf8').trim().split('\n');
      expect(curlCalls).toHaveLength(3);
      expect(curlCalls.filter((call) => !call.startsWith('-q '))).toEqual([]);
    },
    90_000,
  );
});

describe('a model request that would not go to the platform’s address', () => {
  it.each([
    ['address', { fake: { baseUrl: 'http://llm-proxy.invalid/v1' } }],
    ['provider', { other: { baseUrl: 'http://llm-proxy.invalid/v1' } }],
  ])(
    'stops the runtime before the request when the platform gives another %s',
    async (_, providers) => {
      const port = await startProvider();
      layOutImage(port, { prompt: `${PLATFORM_PROMPT}\n` });
      const runtime = startEntrypoint();
      await runtime.prompt('hi');
      expect(requests).toHaveLength(1);

      write(join(root, 'opt', 'nexttime', 'models.json'), JSON.stringify({ providers }));
      const exited = exitCode(runtime.child);
      const answered = runtime.prompt('again').then(
        () => 'answered',
        () => 'no answer',
      );

      expect(await Promise.race([exited, answered])).toBe(1);
      expect(runtime.stderr()).toContain(
        'nexttime-runtime check=model_address result=fail reason=not_the_platform_address',
      );
      expect(requests).toHaveLength(1);
    },
    90_000,
  );
});

/** `entrypoint.sh`'s `egress_probe` on its own (its comment says why): the function's text as the
 *  script holds it, run under the script's `sh -eu`, with a stand-in `curl` first on PATH that
 *  records each call and exits `curlRc` — 0 is a request that went out, 7 no route, 28 a timeout,
 *  56 the proxy's 403 to the CONNECT. Only the given variables, never this process's own proxy
 *  settings. */
function runEgressProbe(
  env: Record<string, string>,
  curlRc: number,
): { code: number | null; lines: string[]; curlCalls: string[] } {
  const probe = /^egress_probe\(\) \{\n[\s\S]*?\n\}$/m.exec(readFileSync(ENTRYPOINT, 'utf8'))?.[0];
  if (probe === undefined) throw new Error('entrypoint.sh defines no egress_probe function');
  const bin = join(root, 'curl-bin');
  const calls = join(root, 'curl-calls');
  rmSync(calls, { force: true });
  write(
    join(bin, 'curl'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\nexit ${curlRc}\n`,
  );
  chmodSync(join(bin, 'curl'), 0o755);
  const result = spawnSync('sh', ['-eu', '-c', `${probe}\negress_probe`], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH ?? ''}`, ...env },
  });
  return {
    code: result.status,
    lines: result.stdout.trim().split('\n'),
    curlCalls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
  };
}

// S11 AA4c-2 review: in admin mode the probe is the `egress_denied` invariant. The skip switch has
// no say there, and no proxy configured is no reason to skip it — curl then goes straight out, and
// that way must be closed too. The whole script never reaches the probe in admin mode here (it
// refuses the test-only root first), so these run the function alone.
describe('entrypoint.sh egress probe', () => {
  const PROXY = { HTTPS_PROXY: 'http://proxy.invalid:3128' };
  const SKIP = { NEXTTIME_SELFCHECK_SKIP_PUBLIC_EGRESS_PROBE: '1' };
  const PROBE_CALL = '-q --max-time 5 -s -o /dev/null https://example.com';

  it.each([
    ['no proxy configured', {}, 'direct'],
    ['a proxy configured', PROXY, 'proxied'],
  ])(
    'admin mode refuses to start when a request goes out with %s, skip switch or not',
    (_, proxy, route) => {
      for (const skip of [{}, SKIP]) {
        expect(runEgressProbe({ NEXTTIME_MODE: 'admin', ...proxy, ...skip }, 0)).toEqual({
          code: 1,
          lines: [
            `nexttime-selfcheck check=egress_denied result=fail reason=${route}_request_allowed`,
          ],
          curlCalls: [PROBE_CALL],
        });
      }
    },
  );

  it.each([
    [7, {}],
    [28, PROXY],
    [56, PROXY],
  ])('admin mode counts curl exit %i as denied, with the skip switch on', (curlRc, proxy) => {
    expect(runEgressProbe({ NEXTTIME_MODE: 'admin', ...SKIP, ...proxy }, curlRc)).toEqual({
      code: 0,
      lines: [`nexttime-selfcheck check=egress_denied result=ok curl_rc=${curlRc}`],
      curlCalls: [PROBE_CALL],
    });
  });

  it.each(['entry', 'worker'])(
    '%s mode keeps the skip switch, the proxy requirement and the non-fatal probe',
    (mode) => {
      expect(runEgressProbe({ NEXTTIME_MODE: mode, ...SKIP }, 0)).toEqual({
        code: 0,
        lines: [
          'nexttime-selfcheck check=egress_via_proxy result=skip reason=NEXTTIME_SELFCHECK_SKIP_PUBLIC_EGRESS_PROBE=1',
        ],
        curlCalls: [],
      });
      expect(runEgressProbe({ NEXTTIME_MODE: mode }, 0)).toEqual({
        code: 1,
        lines: ['nexttime-selfcheck check=egress_via_proxy result=fail reason=no_proxy_configured'],
        curlCalls: [],
      });
      expect(runEgressProbe({ NEXTTIME_MODE: mode, ...PROXY }, 0)).toEqual({
        code: 0,
        lines: ['nexttime-selfcheck check=egress_via_proxy result=ok'],
        curlCalls: [PROBE_CALL],
      });
      expect(runEgressProbe({ NEXTTIME_MODE: mode, ...PROXY }, 56)).toEqual({
        code: 0,
        lines: [
          'nexttime-selfcheck check=egress_via_proxy result=warn reason=proxied_request_failed',
        ],
        curlCalls: [PROBE_CALL],
      });
    },
  );
});

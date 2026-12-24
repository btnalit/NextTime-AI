#!/usr/bin/env node
// scripts/local-stack.mjs — the CI web-e2e stack inside a cloud session's container, so an author
// can check a change end to end before pushing it (.claude/skills/verify, docs/testing.md §4).
//
//   node scripts/local-stack.mjs up [service...]
//                                               build the images from the working tree, bring the
//                                               stack up, seed it. Again after a change: rebuilds
//                                               (only the services named, if any: caddy serves the
//                                               console), migrates, keeps the data
//   node scripts/local-stack.mjs e2e [args...]  Playwright against it; args are Playwright's own
//                                               (a file, -g <title>). No args: the whole suite
//   node scripts/local-stack.mjs cap <capability> [json] [--as owner|operator]
//                                               call one capability, print the answer
//   node scripts/local-stack.mjs sql <query>    query the kernel's database
//   node scripts/local-stack.mjs status         what is running, and where the logins and logs are
//   node scripts/local-stack.mjs down           remove the containers, the data and the .env
//
// It does not describe the stack a second time: `up` runs the steps of .github/workflows/e2e.yml
// itself, from FIRST_STEP to LAST_STEP, except SKIPPED_STEPS. A step added there runs here too; a
// renamed one fails local-stack.test.mjs in CI. Only the image build differs: a cloud container
// reaches the registry through a proxy with its own CA, which a build does not trust, so each
// Dockerfile gets that CA (patchDockerfile) in a copy outside the repository.
//
// Only for a disposable container. It writes the checkout's .env, uses the compose project's own
// name and deletes its volumes, so it refuses anywhere else (refusal).
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Logins and the stack's data: under the home directory, not where others may write. */
export const STATE = join(homedir(), '.cache/nexttime-local-stack');
export const WORKFLOW = '.github/workflows/e2e.yml';
export const FIRST_STEP = 'Build @nexttime/shared';
export const LAST_STEP = 'Prepare the extra packs script (journeys/14, batch E)';
export const BUILD_STEP = 'Build kernel/caddy/llm-proxy images';
export const ENV_STEP = 'Generate CI .env (deploy/ci/env.ci.template)';
/** The session's own DNS server sits in the template's control subnet. A Docker network over it
 *  takes the server's route away: every name that is not a running service then costs the kernel
 *  seconds, and its 3 s gate probes fail. */
export const SUBNETS = {
  NEXTTIME_SUBNET_CONTROL: '198.51.100.0/24',
  NEXTTIME_SUBNET_WORKERS: '198.51.101.0/24',
};
/** Checks of the deployment itself, minutes long, that prepare nothing for the suite. */
export const SKIPPED_STEPS = [
  'Host data ownership (bind-mounted files written by non-root services)',
  "Build @nexttime/attachment-parser (the probes' inputs)",
  'Attachment parser isolation probe',
  'Attachment parser container probe',
];
/** What `up` runs again on a stack that is already seeded; every one of them is idempotent. */
export const REFRESH_STEPS = [
  'Build @nexttime/shared',
  BUILD_STEP,
  'Start postgres',
  'Run kernel migrations',
  'Start kernel/caddy',
  'Start gate-host, fixture-mcp and ci-self-gate',
  'Wait for /api/health via caddy',
  'Seed a discovered gate instance (announce)',
];

const ENV_FILE = join(STATE, 'github.env');
const LOG = join(STATE, 'stack.log');
const READY = join(STATE, 'ready');
const OWNER = join(STATE, 'checkout');
const DATA = join(STATE, 'tmp/nexttime-data');
const COMPOSE = ['compose', '-f', 'docker-compose.yml', '-f', 'deploy/ci/docker-compose.ci.yml'];
/** The build Playwright runs headless in CI too, at the version the container comes with. */
export const PREINSTALLED_CHROMIUM = '/opt/pw-browsers/chromium_headless_shell';

/** The steps of the job that builds the images, whatever it is called. */
export function stackJobSteps(workflow) {
  const job = Object.values(workflow.jobs).find(({ steps }) => steps?.some((step) => step.name === BUILD_STEP));
  if (!job) throw new Error(`${WORKFLOW} has no step "${BUILD_STEP}" (scripts/local-stack.mjs names it)`);
  return job.steps;
}

/** The workflow's steps that bring the stack up, in order. Throws when a name no longer matches. */
export function setupSteps(workflow) {
  const steps = stackJobSteps(workflow);
  const at = (name) => {
    const index = steps.findIndex((step) => step.name === name);
    if (index === -1) throw new Error(`${WORKFLOW} has no step "${name}" (scripts/local-stack.mjs names it)`);
    return index;
  };
  for (const name of [...SKIPPED_STEPS, ...REFRESH_STEPS, ENV_STEP]) at(name);
  const chosen = steps
    .slice(at(FIRST_STEP), at(LAST_STEP) + 1)
    .filter((step) => !SKIPPED_STEPS.includes(step.name));
  for (const step of chosen) {
    if (typeof step.run !== 'string' || /\$\{\{/.test(step.run) || step.if || step.env) {
      throw new Error(`${WORKFLOW} step "${step.name}" needs GitHub to run; scripts/local-stack.mjs cannot`);
    }
  }
  return chosen;
}

/** Makes every stage that starts from a registry image trust the CA in the `localca` context. */
export function patchDockerfile(text) {
  const stages = new Set(['scratch']);
  return text.replace(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/gim, (line, image, name) => {
    const own = !stages.has(image) && !image.includes('$');
    if (name) stages.add(name);
    return own
      ? `${line}\nCOPY --from=localca ca.crt /etc/local-stack-ca.crt\nENV NODE_EXTRA_CA_CERTS=/etc/local-stack-ca.crt`
      : line;
  });
}

/** `KEY=value` lines as GitHub reads them from $GITHUB_ENV; the last one wins. */
export function parseEnv(text) {
  const env = {};
  for (const line of text.split('\n').filter(Boolean)) {
    const eq = line.indexOf('=');
    if (eq < 1 || /<</.test(line.slice(0, eq))) throw new Error('unsupported $GITHUB_ENV line');
    env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return env;
}

/** The .env the workflow wrote, on {@link SUBNETS}; throws when a resolver sits in those too. */
export function withSubnets(dotEnv, resolvConf) {
  let text = dotEnv;
  for (const [key, subnet] of Object.entries(SUBNETS)) {
    const prefix = subnet.slice(0, subnet.lastIndexOf('.') + 1);
    if (resolvConf.includes(`nameserver ${prefix}`)) {
      throw new Error(`this container's DNS server is inside ${subnet}: change SUBNETS in scripts/local-stack.mjs`);
    }
    const line = new RegExp(`^${key}=.*$`, 'm');
    if (!line.test(text)) throw new Error(`the CI .env has no ${key}`);
    text = text.replace(line, `${key}=${subnet}`);
  }
  return text;
}

/** A step's output without the values it masked (`::add-mask::`) and without those lines. */
export function masked(output) {
  const secrets = [...output.matchAll(/^::add-mask::(.+)$/gm)].map((match) => match[1]);
  let text = output.replace(/^::add-mask::.*\n?/gm, '');
  for (const secret of secrets) text = text.replaceAll(secret, '***');
  return text;
}

/** Why this checkout must not be touched, or null. `dotEnv` is its .env (null when absent),
 *  `ready` whether a stack of this script exists, `containers` the compose project's count,
 *  `owner` the other checkout the state belongs to, or null. */
export function refusal({ env, dotEnv, ready, containers, owner }) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') {
    return 'this is not a cloud session container (CLAUDE_CODE_REMOTE is not "true"); `down` deletes the compose project\'s volumes, so it never runs on a machine that may hold a real deployment';
  }
  if (owner !== null) return `the stack belongs to another checkout: use it from ${owner}, or run \`down\` there first`;
  if (dotEnv !== null && !dotEnv.split('\n').includes(`NEXTTIME_DATA=${DATA}`)) {
    return 'the checkout has a .env that this script did not write; move it away first';
  }
  if (containers > 0 && !ready && dotEnv === null) {
    return 'the compose project already has containers that this script did not start';
  }
  return null;
}

/** A file's text, or null when there is none. */
export function readIfThere(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const fail = (message) => {
  console.error(`local-stack: ${message}`);
  process.exit(1);
};
const docker = (args, options = {}) =>
  spawnSync('docker', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20, ...options });
/** What a job's steps, and the scripts they prepare for the specs, find in their environment. */
const stackEnv = () => ({
  GITHUB_ENV: ENV_FILE,
  GITHUB_WORKSPACE: REPO,
  RUNNER_TEMP: join(STATE, 'tmp'),
  ...parseEnv(readIfThere(ENV_FILE) ?? ''),
});

/** A session's container has docker installed but no daemon running, and loses it when it sleeps. */
async function ensureDocker() {
  if (docker(['info']).status === 0) return;
  rmSync('/var/run/docker.pid', { force: true });
  rmSync('/var/run/docker/containerd/containerd.pid', { force: true });
  const log = openSync(join(STATE, 'dockerd.log'), 'a', 0o600);
  spawn('dockerd', [], { detached: true, stdio: ['ignore', log, log] }).unref();
  for (let i = 0; i < 60; i += 1) {
    if (docker(['info']).status === 0) return;
    await sleep(500);
  }
  fail(`dockerd did not start, see ${STATE}/dockerd.log`);
}

/** The gate heartbeat one step leaves running (`while sleep 60 …`), known by its environment. */
function stopHeartbeat() {
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)) {
    try {
      if (readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`LOCAL_STACK_STEP=${STATE}`)) {
        process.kill(Number(pid));
      }
    } catch {
      // Gone already, or not ours to read.
    }
  }
}

function runStep(step) {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    env: {
      ...process.env,
      ...stackEnv(),
      LOCAL_STACK_STEP: STATE,
    },
  });
  return { status: result.status, output: masked(`${result.stdout}${result.stderr}`) };
}

/** The workflow's build step, through copies of the Dockerfiles that trust the session's CA.
 *  `only` names the services to build; empty builds them all. */
function buildImages(step, only) {
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  const args = [...COMPOSE];
  const config = JSON.parse(docker([...COMPOSE, 'config', '--format', 'json']).stdout);
  const listed = /\bbuild\s+([a-z0-9 -]+)/.exec(step.run)[1].trim().split(/\s+/);
  // `up` builds this one on the runner, on first use.
  const all = [...new Set([...listed, 'ci-self-gate'])];
  const unknown = only.filter((service) => !all.includes(service));
  if (unknown.length > 0) return { status: 1, output: `no image for ${unknown.join(', ')}; there are: ${all.join(', ')}` };
  const services = only.length > 0 ? only : all;
  if (ca) {
    mkdirSync(join(STATE, 'ca'), { recursive: true });
    writeFileSync(join(STATE, 'ca/ca.crt'), readFileSync(ca));
    const override = { services: {} };
    for (const service of services) {
      const { context, dockerfile } = config.services[service].build;
      const copy = join(STATE, `${service}.Dockerfile`);
      writeFileSync(copy, patchDockerfile(readFileSync(join(context, dockerfile), 'utf8')));
      override.services[service] = {
        build: { dockerfile: copy, additional_contexts: { localca: join(STATE, 'ca') } },
      };
    }
    // JSON is YAML.
    writeFileSync(join(STATE, 'build.yml'), JSON.stringify(override));
    args.push('-f', join(STATE, 'build.yml'));
  }
  const result = docker([...args, 'build', ...services]);
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

async function up(only) {
  const refresh = readIfThere(READY) !== null;
  if (!refresh && only.length > 0) fail('the first `up` builds everything: leave the service out');
  const install = spawnSync('pnpm', ['install', '--frozen-lockfile'], { cwd: REPO, encoding: 'utf8' });
  if (install.status !== 0) fail(`pnpm install failed:\n${install.stdout}${install.stderr}`);
  mkdirSync(join(STATE, 'tmp'), { recursive: true });
  if (!refresh) {
    // A first `up` that stopped halfway leaves half the seeds: start over.
    clear();
    mkdirSync(join(STATE, 'tmp'), { recursive: true });
    writeFileSync(ENV_FILE, '', { mode: 0o600 });
    writeFileSync(OWNER, REPO);
  }
  stopHeartbeat();
  // Not at the top: a fresh checkout has no node_modules until the install above.
  const { parse } = await import('yaml');
  let steps = setupSteps(parse(readFileSync(join(REPO, WORKFLOW), 'utf8')));
  if (refresh) steps = steps.filter((step) => REFRESH_STEPS.includes(step.name));
  for (const step of steps) {
    const start = Date.now();
    const { status, output } = step.name === BUILD_STEP ? buildImages(step, only) : runStep(step);
    appendFileSync(LOG, `\n=== ${step.name}\n${output}`, { mode: 0o600 });
    console.log(`${status === 0 ? 'ok  ' : 'FAIL'} ${String(Math.round((Date.now() - start) / 1000)).padStart(4)}s  ${step.name}`);
    if (status !== 0) {
      console.error(output.trimEnd().split('\n').slice(-40).join('\n'));
      fail(`stopped at "${step.name}"; the whole log is ${LOG}`);
    }
    if (step.name === ENV_STEP) {
      const dotEnv = join(REPO, '.env');
      writeFileSync(dotEnv, withSubnets(readFileSync(dotEnv, 'utf8'), readFileSync('/etc/resolv.conf', 'utf8')));
    }
  }
  writeFileSync(READY, '');
  status();
}

function clear() {
  stopHeartbeat();
  const dotEnv = join(REPO, '.env');
  if (existsSync(dotEnv)) {
    docker([...COMPOSE, 'down', '-v', '--remove-orphans']);
    rmSync(dotEnv);
  }
  rmSync(STATE, { recursive: true, force: true });
}

function e2e(args) {
  // The repository pins its own Playwright, which does not look for the container's browser.
  const config = join(STATE, 'playwright.config.ts');
  const web = join(REPO, 'packages/web');
  writeFileSync(
    config,
    `import base from '${web}/playwright.config.ts';
export default {
  ...base,
  testDir: '${web}/e2e',
  outputDir: '${STATE}/test-results',
  // Its baselines are the CI runner's: fonts render differently here, so every image would differ.
  projects: base.projects.map((project) => ({
    ...project,
    testIgnore: [...[project.testIgnore ?? []].flat(), /00-gates[\\\\/]screenshot\\.spec\\.ts$/],
  })),
  use: { ...base.use, trace: 'off'${
    existsSync(PREINSTALLED_CHROMIUM) ? `, launchOptions: { executablePath: '${PREINSTALLED_CHROMIUM}' }` : ''
  } },
};
`,
  );
  // One file or title: without what the projects depend on, which is every other spec. All of them:
  // CI's one retry, so the answer is CI's and a test that passes the second time is named flaky.
  const only = args.length > 0 ? ['--no-deps'] : ['--retries', '1'];
  const result = spawnSync(
    'pnpm',
    ['--filter', '@nexttime/web', 'exec', 'playwright', 'test', '--config', config, ...only, ...args],
    { cwd: REPO, stdio: 'inherit', env: { ...process.env, ...stackEnv() } },
  );
  process.exit(result.status ?? 1);
}

/** One capability through caddy, the way a client with an API key calls it. */
export function callCapability(name, params, { apiKey, ca }) {
  return new Promise((resolve, reject) => {
    const req = request(
      `https://127.0.0.1:8443/api/cap/${name}`,
      {
        method: 'POST',
        // Signed by this stack's own caddy, for the address it has inside the network, not loopback.
        ca,
        checkServerIdentity: () => undefined,
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(params));
  });
}

async function cap(args) {
  const as = args.includes('--as') ? args.splice(args.indexOf('--as'), 2)[1] : 'owner';
  const variable = { owner: 'WEB_E2E_API_KEY', operator: 'WEB_E2E_API_KEY_B' }[as];
  if (!variable || !args[0]) fail('usage: cap <capability> [json] [--as owner|operator]');
  const { stdout: ca } = docker([...COMPOSE, 'exec', '-T', 'caddy', 'cat', '/data/caddy/pki/authorities/local/root.crt']);
  const { status: code, body } = await callCapability(args[0], JSON.parse(args[1] ?? '{}'), {
    apiKey: stackEnv()[variable],
    ca,
  });
  let text = body;
  try {
    text = JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    // Not JSON: shown as it came.
  }
  console.log(`HTTP ${code}\n${text}`);
  process.exit(code === 200 ? 0 : 1);
}

function sql(query) {
  const result = docker(
    [...COMPOSE, 'exec', '-T', 'postgres', 'psql', '-U', 'nexttime', '-d', 'nexttime', '-v', 'ON_ERROR_STOP=1'],
    { input: `${query}\n`, stdio: ['pipe', 'inherit', 'inherit'] },
  );
  process.exit(result.status ?? 1);
}

function status() {
  const ps = docker([...COMPOSE, 'ps', '-a', '--format', '{{.Service}}\t{{.Status}}']);
  console.log(ps.stdout.trimEnd() || 'nothing is running');
  if (readIfThere(READY) === null) return;
  console.log(`\nconsole   https://127.0.0.1:8443 (caddy's own CA)`);
  console.log(`logins    ${ENV_FILE} (0600; WEB_E2E_*: owner, admin, a temporary operator)`);
  console.log(`logs      docker compose -f docker-compose.yml -f deploy/ci/docker-compose.ci.yml logs kernel`);
}

async function main([command, ...args]) {
  if (!['up', 'e2e', 'cap', 'sql', 'status', 'down'].includes(command)) {
    fail('usage: up [service ...] | e2e [playwright args] | cap <capability> [json] [--as owner|operator] | sql <query> | status | down');
  }
  if (process.env.CLAUDE_CODE_REMOTE === 'true') {
    mkdirSync(STATE, { recursive: true, mode: 0o700 });
    await ensureDocker();
  }
  const dotEnv = readIfThere(join(REPO, '.env'));
  const project = docker(['ps', '-aq', '--filter', `label=com.docker.compose.project.working_dir=${REPO.replace(/\/$/, '')}`]);
  const owner = readIfThere(OWNER);
  const why = refusal({
    env: process.env,
    dotEnv,
    ready: readIfThere(READY) !== null,
    containers: (project.stdout ?? '').split('\n').filter(Boolean).length,
    owner: owner !== null && owner !== REPO && existsSync(owner) ? owner : null,
  });
  if (why) fail(why);
  if (['e2e', 'cap', 'sql'].includes(command)) {
    if (readIfThere(READY) === null) fail('no stack yet: node scripts/local-stack.mjs up');
    const running = docker([...COMPOSE, 'ps', '--status', 'running', '--services']).stdout.split('\n');
    if (!running.includes('kernel')) fail('the stack has stopped (the container slept): node scripts/local-stack.mjs up');
  }
  if (command === 'up') await up(args);
  else if (command === 'down') clear();
  else if (command === 'e2e') e2e(args);
  else if (command === 'cap') await cap(args);
  else if (command === 'sql') sql(args.join(' '));
  else status();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}

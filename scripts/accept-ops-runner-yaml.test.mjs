// node --test scripts/accept-ops-runner-yaml.test.mjs — how ops_runner_step in scripts/accept_s2.sh
// and the worker-setup step of scripts/demo.sh read the JSON their `docker compose run` prints. Newer compose writes progress lines ("Container …
// Creating") to stderr, beside the warnings it always wrote there; the step merged stderr into the
// JSON and failed an upgrade's acceptance for it. Both scripts run everything when sourced, so this
// cuts the lines out of them (the function; demo.sh's read and its check) and runs them under POSIX
// sh with a stand-in `docker` first on PATH. No Docker is needed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const STEP = readFileSync('scripts/accept_s2.sh', 'utf8').match(/^ops_runner_step\(\) \{\n.*?^\}$/ms)?.[0];
const DEMO = readFileSync('scripts/demo.sh', 'utf8').match(
  /^ {2}yaml_json=\$\(docker compose run.*?^ {2}esac$/ms,
)?.[0];

const PROGRESS = [
  'time="2026-01-01T00:00:00Z" level=warning msg="Found orphan containers (x-old-1) for this project."',
  ' Container x-kernel-run-0 Creating ',
  ' Container x-kernel-run-0 Created ',
];
const DOC = '{"name":"ops-runner","capabilities":["request_action"]}';

/**
 * Runs `script(calls)` under sh with a `docker` that prints `stderr` lines, then `stdout`, and exits
 * `status`. Returns the script's exit status, both of its streams and what it wrote to `calls`.
 */
function runSh(script, { stdout = '', stderr = [], status = 0 }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'accept-ops-runner-'));
  try {
    writeFileSync(path.join(dir, 'stdout'), stdout);
    writeFileSync(path.join(dir, 'stderr'), stderr.map((line) => `${line}\n`).join(''));
    const calls = path.join(dir, 'calls');
    writeFileSync(calls, '');
    const docker = path.join(dir, 'docker');
    writeFileSync(docker, `#!/bin/sh\ncat "${dir}/stderr" >&2\ncat "${dir}/stdout"\nexit ${status}\n`);
    chmodSync(docker, 0o755);
    const result = spawnSync('sh', ['-c', script(calls)], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    return {
      status: result.status,
      out: result.stdout,
      err: result.stderr,
      calls: readFileSync(calls, 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** ops_runner_step, with `cap` recording one line per call: capability, then params. */
function runStep(docker) {
  assert.ok(STEP, 'ops_runner_step not found in scripts/accept_s2.sh');
  return runSh(
    (calls) => `. scripts/lib/accept-common.sh
cap() {
  printf '%s %s\\n' "$2" "$3" >> "${calls}"
  printf 'HTTP_STATUS=200\\nEXTRACTED=["def-1",1]\\n'
}
${STEP}
ops_runner_step`,
    docker,
  );
}

/** demo.sh's read and check, then the JSON it would propose. */
function runDemo(docker) {
  assert.ok(DEMO, "demo.sh's yaml_json block not found");
  return runSh(
    () => `step_fail() { printf 'STEP_FAIL %s %s\\n' "$1" "$2" >&2; exit 1; }
GATEKEEPER_ID_DOCKER=g MODEL=m
${DEMO}
printf '%s' "$yaml_json"`,
    docker,
  );
}

test('compose progress and warning lines on stderr do not reach the JSON', () => {
  const r = runStep({ stdout: DOC, stderr: PROGRESS });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /^PASS ops-runner-publish /m);
  assert.equal(r.calls.split('\n')[0], `propose_worker_definition {"kind":"worker","definition":${DOC}}`);
});

test('output that is not JSON still fails, and proposes nothing', () => {
  const r = runStep({ stdout: 'something else', stderr: PROGRESS });
  assert.equal(r.status, 1);
  assert.match(r.err, /^FAIL ops-runner-yaml .*something else/m);
  assert.equal(r.calls, '');
});

test('a failed run shows its error from stderr', () => {
  const r = runStep({ stderr: [...PROGRESS, 'Error: ENOENT ops-runner.yaml'], status: 1 });
  assert.equal(r.status, 1);
  assert.match(r.err, /^Error: ENOENT ops-runner\.yaml$/m);
  assert.match(r.err, /^FAIL ops-runner-yaml .*exit 1/m);
  assert.equal(r.calls, '');
});

test('a run that exits non-zero fails even when it printed JSON', () => {
  const r = runStep({ stdout: DOC, status: 1 });
  assert.equal(r.status, 1);
  assert.match(r.err, /^FAIL ops-runner-yaml .*exit 1/m);
  assert.equal(r.calls, '');
});

test('demo.sh: compose progress and warning lines on stderr do not reach the JSON', () => {
  const r = runDemo({ stdout: DOC, stderr: PROGRESS });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, DOC);
});

test('demo.sh: a failed run or output that is not JSON still fails', () => {
  for (const docker of [
    { stdout: 'something else', stderr: PROGRESS },
    { stdout: DOC, stderr: ['Error: boom'], status: 1 },
  ]) {
    const r = runDemo(docker);
    assert.equal(r.status, 1);
    assert.match(r.err, /^STEP_FAIL worker-setup /m);
    assert.equal(r.out, '');
  }
});

// node --test scripts/accept-ops-runner-yaml.test.mjs — how ops_runner_step in scripts/accept_s2.sh
// reads the JSON its `docker compose run` prints. Newer compose writes progress lines ("Container …
// Creating") to stderr, beside the warnings it always wrote there; the step merged stderr into the
// JSON and failed an upgrade's acceptance for it. accept_s2.sh runs a whole suite when sourced, so
// this cuts the one function out of it and runs it under POSIX sh with scripts/lib/accept-common.sh,
// a stand-in `docker` first on PATH and a stand-in `cap`. No Docker is needed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const STEP = readFileSync('scripts/accept_s2.sh', 'utf8').match(/^ops_runner_step\(\) \{\n.*?^\}$/ms)?.[0];

const PROGRESS = [
  'time="2026-01-01T00:00:00Z" level=warning msg="Found orphan containers (x-old-1) for this project."',
  ' Container x-kernel-run-0 Creating ',
  ' Container x-kernel-run-0 Created ',
];
const DOC = '{"name":"ops-runner","capabilities":["request_action"]}';

/**
 * Runs the step against a `docker` that prints `stderr` lines, then `stdout`, and exits `status`.
 * Returns the script's exit status, both of its streams and what reached `cap` (one line per call:
 * capability, then params).
 */
function runStep({ stdout = '', stderr = [], status = 0 }) {
  assert.ok(STEP, 'ops_runner_step not found in scripts/accept_s2.sh');
  const dir = mkdtempSync(path.join(tmpdir(), 'accept-ops-runner-'));
  try {
    writeFileSync(path.join(dir, 'stdout'), stdout);
    writeFileSync(path.join(dir, 'stderr'), stderr.map((line) => `${line}\n`).join(''));
    const calls = path.join(dir, 'calls');
    writeFileSync(calls, '');
    const docker = path.join(dir, 'docker');
    writeFileSync(docker, `#!/bin/sh\ncat "${dir}/stderr" >&2\ncat "${dir}/stdout"\nexit ${status}\n`);
    chmodSync(docker, 0o755);
    const script = `. scripts/lib/accept-common.sh
cap() {
  printf '%s %s\\n' "$2" "$3" >> "${calls}"
  printf 'HTTP_STATUS=200\\nEXTRACTED=["def-1",1]\\n'
}
${STEP}
ops_runner_step`;
    const result = spawnSync('sh', ['-c', script], {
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

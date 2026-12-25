// node --test scripts/accept-reply-flags.test.mjs — the real-model reply checks in
// scripts/lib/accept-common.sh (reply_says_running, reply_says_unavailable), run through POSIX sh
// exactly as accept_s2.sh / accept_s3.sh call them: on the lower-cased reply text. And what the
// `reask` scenario makes of a Turn (scripts/lib/accept-s2-real-reask.sh).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

function flag(fn, reply) {
  return execFileSync('sh', ['-c', `. scripts/lib/accept-common.sh && ${fn} "$1"`, 'sh', reply], {
    encoding: 'utf8',
  }).trim();
}

test('reply_says_running: a running container counts', () => {
  for (const reply of [
    '镜像 alpine:3.20@sha256:d9e853e87e55，运行状态：运行中',
    '镜像 alpine:3.20，容器正在运行（up since 2026-10-09t07:00:00z）',
    'image alpine:3.20, state: running',
  ]) {
    assert.equal(flag('reply_says_running', reply), '1', reply);
  }
});

test('reply_says_running: echoing the question or a stopped state does not count', () => {
  for (const reply of [
    '镜像 alpine:3.20，运行状态：已停止（exited）',
    '镜像 alpine:3.20，当前未运行',
    '镜像 alpine:3.20，运行状态未知',
    'image alpine:3.20, the container is not running',
    'image alpine:3.20, state: exited (0)',
    '',
  ]) {
    assert.equal(flag('reply_says_running', reply), '0', reply);
  }
});

test('reply_says_unavailable: flags "could not see it" replies only', () => {
  assert.equal(flag('reply_says_unavailable', '我无法看到这个容器的命令'), '1');
  assert.equal(
    flag('reply_says_unavailable', 'the command is not available through the gate'),
    '1',
  );
  assert.equal(flag('reply_says_unavailable', '镜像 alpine:3.20，运行中'), '0');
});

test('reask: a gate read answered with an error is not put down to the model', () => {
  const outcome = (recalled, reads, error, session = 'RK_REFUSED=1 RK_CUTS=1 RK_REASONS=refused') =>
    execFileSync(
      'sh',
      [
        '-c',
        `. scripts/lib/accept-s2-real-reask.sh; ${session} RK_ANSWERED=1; reask_outcome completed "$@"`,
        'sh',
        recalled,
        reads,
        error,
      ],
      { encoding: 'utf8' },
    ).trim();
  assert.equal(outcome('1', '1', ''), 'ok');
  assert.equal(outcome('1', '1', 'gate_timeout'), 'ok');
  assert.equal(outcome('1', '0', 'credential_unavailable'), 'read_error');
  assert.equal(outcome('1', '0', ''), 'model_miss');
  assert.equal(outcome('0', '1', ''), 'model_miss');
  assert.equal(outcome('1', '1', '', 'RK_REFUSED=0 RK_CUTS=0 RK_REASONS='), 'not_exercised');
  assert.equal(outcome('1', '1', '', 'RK_REFUSED=2 RK_CUTS=1 RK_REASONS=refused'), 'fail');
});

test("reask: the error code comes from the kernel's log of that Turn alone", () => {
  const line = (turn, capability, code) =>
    JSON.stringify({
      level: 50,
      correlationId: turn,
      capability,
      errorName: 'X',
      code,
      status: 424,
    });
  const log = [
    line('turn-1', 'observe_operation', 'other_turn'),
    line('turn-2', 'request_action', 'other_capability'),
    line('turn-2', 'observe_operation', 'credential_unavailable'),
    line('turn-2', 'observe_operation', 'credential_unavailable'),
  ].join('\n');
  const read = (turn) =>
    execFileSync(
      'sh',
      [
        '-c',
        '. scripts/lib/accept-s2-real-reask.sh; docker() { printf "%s\\n" "$LOG"; }; reask_read_error "$1"',
        'sh',
        turn,
      ],
      { encoding: 'utf8', env: { ...process.env, LOG: log } },
    ).trim();
  assert.equal(read('turn-2'), 'credential_unavailable');
  assert.equal(read('turn-3'), '');
  assert.equal(read(''), '');
});

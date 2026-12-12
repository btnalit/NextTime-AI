// Tests for scripts/lib/rollback-orphans.sh (legacy 1098): which services the checked-out compose
// project defines that an older release's docker-compose.yml does not — the containers a rollback to
// that release leaves as orphans. Each case is a scratch git repository with two commits of a
// docker-compose.yml; the listing runs the real `docker compose config` (no daemon needed), since
// what it reads across profiles and without the other version's variables is the point. Without a
// docker CLI the cases are skipped outside CI and fail in CI.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'rollback-orphans.sh');
const root = mkdtempSync(path.join(tmpdir(), 'rollback-orphans-'));
after(() => rmSync(root, { recursive: true, force: true }));

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
const skip = !hasCompose && !process.env.CI ? 'no docker compose CLI on this machine' : false;

// Neither file sets a variable: both carry a required one, so a listing that interpolates fails.
const OLD = `services:
  postgres:
    image: postgres:16
    ports: ["\${KERNEL_BIND_ADDR:?set it}:5432:5432"]
  kernel:
    image: kernel
  backup:
    image: backup
    profiles: ["ops"]
  fake-llm:
    image: fake-llm
    profiles: ["test"]
  parser:
    image: parser
`;
const NEW = `services:
  postgres:
    image: postgres:16
    ports: ["\${KERNEL_BIND_ADDR:?set it}:5432:5432"]
  kernel:
    image: kernel
  backup:
    image: backup
  fake-llm:
    image: fake-llm
    profiles: ["test"]
  attachment-parser:
    image: attachment-parser
    environment:
      PARSER_TIMEOUT: \${PARSER_TIMEOUT:?set it}
  accept-s2-new-fixture:
    image: fixture
    profiles: ["accept-s2"]
`;

let n = 0;
/** A repository whose tag `old` holds `oldCompose` and whose checkout holds `newCompose`. */
function repo(oldCompose, newCompose) {
  const dir = path.join(root, `r${n++}`);
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  spawnSync('git', ['init', '-q', dir]);
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  writeFileSync(path.join(dir, 'docker-compose.yml'), oldCompose);
  git('add', '.');
  git('commit', '-qm', 'old');
  git('tag', 'old');
  writeFileSync(path.join(dir, 'docker-compose.yml'), newCompose);
  git('commit', '-qam', 'new');
  return dir;
}

function orphans(dir, ref = 'old') {
  const r = spawnSync('sh', ['-c', '. "$1" && rollback_orphans "$2"', 'sh', LIB, ref], {
    cwd: dir,
    encoding: 'utf8',
    // No variable the files ask for is set; COMPOSE_* from the caller's environment stays out.
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test('lists what only the checkout defines, in any profile, sorted', { skip }, () => {
  const r = orphans(repo(OLD, NEW));
  assert.equal(r.status, 0, r.err);
  // attachment-parser is new; so is a fixture behind a profile, which compose also counts as an
  // orphan of the older project once its container exists.
  assert.equal(r.out, 'accept-s2-new-fixture attachment-parser');
});

test('a service the older release keeps behind a profile is not an orphan of it', { skip }, () => {
  // backup is in the default set now and behind `ops` in the older file; fake-llm is behind `test`
  // in both. Neither is removed: the older release still defines them.
  const r = orphans(repo(OLD, NEW));
  assert.equal(r.status, 0, r.err);
  assert.doesNotMatch(r.out, /\bbackup\b|\bfake-llm\b/);
});

test('a service only the older release defines is not listed', { skip }, () => {
  // `parser` is gone from the checkout; matched as a whole name, it also keeps attachment-parser
  // (whose name contains it) listed in the first case.
  const r = orphans(repo(OLD, NEW));
  assert.equal(r.status, 0, r.err);
  assert.ok(!r.out.split(' ').includes('parser'), r.out);
});

test('nothing printed when the checkout adds no service', { skip }, () => {
  const r = orphans(repo(OLD, OLD.replace('image: kernel', 'image: kernel2')));
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, '');
});

test('returns 1 when the older release defines no service at all', { skip }, () => {
  // An empty list would otherwise make every service of the checkout an orphan.
  const r = orphans(repo('services: {}\n', NEW));
  assert.equal(r.status, 1);
  assert.equal(r.out, '');
});

test('returns 1 and prints nothing when the older release cannot be read', { skip }, () => {
  const r = orphans(repo(OLD, NEW), 'no-such-tag');
  assert.equal(r.status, 1);
  assert.equal(r.out, '');
});

test('returns 1 and prints nothing when the checkout has no compose file to list', { skip }, () => {
  const dir = repo(OLD, NEW);
  rmSync(path.join(dir, 'docker-compose.yml'));
  const r = orphans(dir);
  assert.equal(r.status, 1);
  assert.equal(r.out, '');
});

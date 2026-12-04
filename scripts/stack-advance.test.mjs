// Tests for scripts/stack-advance.mjs: a stacked branch follows main after squash merges without
// re-resolving the layers below it, and every merge it makes would pass pr-gate's base-merge check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { advance, contained } from './stack-advance.mjs';

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'stack-advance-test-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const write = (file, text) => writeFileSync(join(dir, file), `${text}\n`);
  const commit = (message, files) => {
    for (const [file, text] of Object.entries(files)) write(file, text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  /** What the host does on a squash merge: one commit on main with the PR head's tree. */
  const squash = (head) => {
    const main = git('rev-parse', 'main');
    const sha = git('commit-tree', `${head}^{tree}`, '-p', main, '-m', 'squash');
    git('checkout', '-q', '--detach');
    git('update-ref', 'refs/heads/main', sha);
    git('checkout', '-q', 'main');
    return sha;
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, git, commit, squash, cleanup };
}

/** A two-layer stack: `a` edits a line, `b` (on top of `a`) edits the same line again. */
function stack() {
  const r = repo();
  r.commit('base', { 'f.txt': 'one', 'g.txt': 'g' });
  r.git('checkout', '-q', '-b', 'a');
  const aHead = r.commit('a', { 'f.txt': 'two' });
  r.git('checkout', '-q', '-b', 'b');
  const bHead = r.commit('b', { 'f.txt': 'three', 'h.txt': 'h' });
  r.git('checkout', '-q', 'main');
  return { ...r, aHead, bHead };
}

/** Every merge in `from..HEAD` changes only files its second parent brought (pr-gate's bringsOnly). */
function bringsOnlyMain(r, from) {
  for (const merge of r.git('rev-list', '--merges', `${from}..HEAD`).split('\n').filter(Boolean)) {
    const changed = r.git('diff', '--name-only', `${merge}^1`, merge).split('\n').filter(Boolean);
    const brought = r
      .git('diff', '--name-only', `${merge}^1...${merge}^2`)
      .split('\n')
      .filter(Boolean);
    for (const file of changed)
      assert.ok(brought.includes(file), `${merge} changes ${file} main did not bring`);
  }
}

test('a plain merge of main would conflict; the walk records the squash and keeps the tree', () => {
  const r = stack();
  try {
    const squashed = r.squash(r.aHead);
    r.git('checkout', '-q', '--detach', r.bHead);
    assert.throws(() => r.git('merge', '-q', '--no-edit', 'main'));
    r.git('merge', '--abort');

    const steps = advance(r.dir, {
      main: 'main',
      prHeadOf: (c) => (c === squashed ? r.aHead : null),
    });
    assert.deepEqual(steps, [{ commit: squashed, kind: 'ours' }]);
    assert.equal(r.git('diff', r.bHead, 'HEAD'), '', 'the branch tree is unchanged');
    assert.equal(r.git('merge-base', 'HEAD', 'main'), squashed, 'not behind main any more');
    assert.equal(
      r.git('diff', '--name-only', 'main', 'HEAD'),
      'f.txt\nh.txt',
      'only b’s own change is left',
    );
    bringsOnlyMain(r, r.bHead);
  } finally {
    r.cleanup();
  }
});

test('other main commits are merged normally, in order', () => {
  const r = stack();
  try {
    const other = r.commit('other', { 'g.txt': 'g2' });
    const squashed = r.squash(r.aHead);
    r.git('checkout', '-q', '--detach', r.bHead);
    const steps = advance(r.dir, {
      main: 'main',
      prHeadOf: (c) => (c === squashed ? r.aHead : null),
    });
    assert.deepEqual(
      steps.map((s) => [s.commit, s.kind]),
      [
        [other, 'merge'],
        [squashed, 'ours'],
      ],
    );
    assert.equal(r.git('show', 'HEAD:g.txt'), 'g2');
    assert.equal(r.git('show', 'HEAD:f.txt'), 'three');
    bringsOnlyMain(r, r.bHead);
  } finally {
    r.cleanup();
  }
});

test('a PR that merged main into itself before its squash still counts as contained', () => {
  const r = stack();
  try {
    const other = r.commit('other', { 'g.txt': 'g2' });
    r.git('checkout', '-q', '--detach', r.aHead);
    r.git('merge', '-q', '--no-edit', other);
    const aFinal = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', 'main');
    const squashed = r.squash(aFinal);
    r.git('checkout', '-q', '--detach', r.bHead);
    const steps = advance(r.dir, {
      main: 'main',
      prHeadOf: (c) => (c === squashed ? aFinal : null),
    });
    assert.deepEqual(
      steps.map((s) => s.kind),
      ['merge', 'ours'],
    );
    assert.equal(r.git('diff', '--name-only', 'main', 'HEAD'), 'f.txt\nh.txt');
  } finally {
    r.cleanup();
  }
});

test('a lower PR whose merge carries a hand edit is not contained: its work would be dropped', () => {
  const r = stack();
  try {
    const other = r.commit('other', { 'g.txt': 'g2' });
    r.git('checkout', '-q', '--detach', r.aHead);
    r.git('merge', '-q', '--no-edit', '--no-commit', other);
    r.commit('merge main, plus an edit', { 'i.txt': 'resolved by hand' });
    const aFinal = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', 'main');
    const squashed = r.squash(aFinal);
    r.git('checkout', '-q', '--detach', r.bHead);
    assert.equal(contained(r.dir, aFinal), false);
    const steps = advance(r.dir, {
      main: 'main',
      prHeadOf: (c) => (c === squashed ? aFinal : null),
    });
    assert.deepEqual(
      steps.map((s) => [s.commit, s.kind]),
      [
        [other, 'merge'],
        [squashed, 'conflict'],
      ],
      'the squash is merged for real, so a person sees the conflict instead of losing i.txt',
    );
    r.git('merge', '--abort');
  } finally {
    r.cleanup();
  }
});

test('a layer two up records a squash whose PR recorded the layer below it with -s ours', () => {
  const r = stack();
  try {
    r.git('checkout', '-q', '-b', 'c', r.bHead);
    const cHead = r.commit('c', { 'f.txt': 'four' });
    r.git('checkout', '-q', 'main');
    const aSquash = r.squash(r.aHead);
    // b is brought up to main before it merges; its record of a's squash keeps b's tree.
    r.git('checkout', '-q', '--detach', r.bHead);
    advance(r.dir, { main: 'main', prHeadOf: (c) => (c === aSquash ? r.aHead : null) });
    const bFinal = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', 'main');
    const bSquash = r.squash(bFinal);
    r.git('checkout', '-q', '--detach', cHead);
    const heads = { [aSquash]: r.aHead, [bSquash]: bFinal };
    const steps = advance(r.dir, { main: 'main', prHeadOf: (c) => heads[c] ?? null });
    assert.deepEqual(
      steps.map((s) => [s.commit, s.kind]),
      [
        [aSquash, 'ours'],
        [bSquash, 'ours'],
      ],
      'b’s record merge changed nothing, so b counts as contained; merging b’s squash would conflict on f.txt',
    );
    assert.equal(r.git('diff', cHead, 'HEAD'), '', 'the branch tree is unchanged');
    assert.equal(
      r.git('diff', '--name-only', 'main', 'HEAD'),
      'f.txt',
      'only c’s own change is left',
    );
    bringsOnlyMain(r, cHead);
  } finally {
    r.cleanup();
  }
});

test('a squash the branch does not contain is merged, and a real conflict stops the walk', () => {
  const r = stack();
  try {
    r.git('checkout', '-q', '-b', 'c', 'main');
    const cHead = r.commit('c', { 'f.txt': 'four' });
    r.git('checkout', '-q', 'main');
    const squashed = r.squash(cHead);
    r.git('checkout', '-q', '--detach', r.bHead);
    assert.equal(contained(r.dir, cHead), false);
    const steps = advance(r.dir, { main: 'main', prHeadOf: () => cHead });
    assert.deepEqual(steps, [{ commit: squashed, kind: 'conflict' }]);
    r.git('merge', '--abort');
  } finally {
    r.cleanup();
  }
});

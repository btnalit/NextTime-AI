// Unit tests for scripts/guards/gate-loosened.mjs; CI (`guards`) runs the guard itself against the
// pull request's base.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loosened, newApprovals } from './gate-loosened.mjs';

const MAP = {
  seats: { kernel: '内核', credentials: '凭据', 'host-ci': '主机与 CI' },
  stewardOnly: [],
  labelSeats: { 'ratchet-raise': ['host-ci'] },
  rules: [
    { name: '凭据', risk: 'R3', seats: ['credentials', 'kernel'], paths: ['src/secret/**', 'src/gate*'] },
    { name: '内核', risk: 'R1', seats: ['kernel'], paths: ['src/**'] },
  ],
  default: { name: '未归类', risk: 'R1', seats: ['kernel'] },
};
const LOOP = { repository: { requiredChecks: ['guards', 'test'] } };
const FILES = ['src/secret/a.ts', 'src/secret/b.ts', 'src/gate.ts', 'src/main.ts'];
/** loosened() of the map after `edit`, and of the loop state `loop`. */
function after(edit = () => {}, { loop = LOOP, files = FILES } = {}) {
  const map = structuredClone(MAP);
  edit(map);
  return loosened({ map: MAP, loop: LOOP }, { map, loop }, files);
}

test('loosened: a lower tier and a seat less are found, for the files they hit', () => {
  assert.deepEqual(after(), []);
  assert.deepEqual(
    after((m) => {
      m.rules[0].risk = 'R2';
    }),
    ['docs/state/review-map.json: risk R3 -> R2 for src/secret/a.ts and 2 more'],
  );
  assert.deepEqual(
    after((m) => {
      m.rules[0].seats = ['credentials'];
    }),
    ['docs/state/review-map.json: no longer asks the kernel seat for src/secret/a.ts and 2 more'],
  );
});

test('loosened: a path taken out while its file stays, or a lower rule put before it, is the same thing', () => {
  const dropped = ['docs/state/review-map.json: risk R3 -> R1 for src/gate.ts', 'docs/state/review-map.json: no longer asks the credentials seat for src/gate.ts'];
  assert.deepEqual(
    after((m) => m.rules[0].paths.pop()),
    dropped,
  );
  assert.deepEqual(
    after((m) => m.rules.unshift({ name: '先到', risk: 'R1', seats: ['kernel'], paths: ['src/gate.ts'] })),
    dropped,
  );
});

test('loosened: stricter, renamed, split and reordered rules, and a path that went with its file, are not', () => {
  assert.deepEqual(
    after((m) => {
      m.rules[1].risk = 'R2';
      m.rules[1].seats = ['kernel', 'host-ci'];
    }),
    [],
  );
  assert.deepEqual(
    after((m) => {
      const [first] = m.rules;
      m.rules.splice(0, 1, { ...first, name: '门', paths: ['src/gate*'] }, { ...first, name: '密钥', paths: ['src/secret/**'] });
    }),
    [],
  );
  assert.deepEqual(
    after((m) => m.rules[0].paths.pop(), { files: FILES.filter((f) => f !== 'src/gate.ts') }),
    [],
  );
});

test('loosened: a label that asks for a seat less, and a required check less', () => {
  const label = ['docs/state/review-map.json: the label ratchet-raise no longer asks the host-ci seat'];
  assert.deepEqual(
    after((m) => {
      m.labelSeats['ratchet-raise'] = ['kernel'];
    }),
    label,
  );
  assert.deepEqual(
    after((m) => {
      m.labelSeats = undefined;
    }),
    label,
  );
  assert.deepEqual(after(undefined, { loop: { repository: { requiredChecks: ['test', 'web-e2e'] } } }), ['docs/state/loop.json: guards is no longer a required check']);
  assert.deepEqual(after(undefined, { loop: {} }).length, 2);
});

test('newApprovals: a T3 row that this change adds and that says who allowed it', () => {
  const t3 = { id: 'LC-002', tier: 'T3', approvedBy: '维护者 2027-01-02' };
  const base = { changes: [{ id: 'LC-001', tier: 'T3', approvedBy: '维护者 2026-12-31' }] };
  assert.deepEqual(newApprovals(base, { changes: [...base.changes, t3] }), ['LC-002']);
  assert.deepEqual(newApprovals({}, { changes: [t3] }), ['LC-002']); // the base has no ledger yet
  assert.deepEqual(newApprovals(base, base), []); // an earlier approval is not this one's
  assert.deepEqual(newApprovals(base, { changes: [{ ...t3, tier: 'T2' }] }), []);
  assert.deepEqual(newApprovals(base, { changes: [{ ...t3, approvedBy: undefined }] }), []);
});

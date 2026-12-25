// Unit tests for scripts/guards/journeys.mjs. They use fixtures only: the guard itself runs against
// the real docs/state/journeys.json in the `guards` job, which also runs on docs-only changes (this
// file's job does not).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LAYERS, checkout, lintJourneys, openGaps, tableChanges } from './journeys.mjs';

const TABLE = {
  schema: 1,
  about: '说明',
  mustPlace: [
    { dir: 'e2e/journeys', suffix: '.spec.ts' },
    { dir: 'deploy/prompts', suffix: '.txt' },
  ],
  journeys: [
    {
      id: 'chat',
      name: '登录、对话、回答',
      layers: {
        pr: { covered: [{ file: 'e2e/journeys/01-chat.spec.ts' }] },
        staging: { covered: [{ file: 'scripts/accept.sh', has: 'chat_step' }], gaps: [{ what: '三个对话同时发', task: '遗留 1180', gate: true }] },
        real: { gaps: [{ what: '还没跑过真实模型', task: 'chain-real' }] },
        host: { covered: [{ file: 'docs/accept.md' }, { file: 'deploy/prompts/patrol.txt' }] },
      },
    },
    {
      id: 'console-look',
      name: '控制台外观',
      layers: {
        pr: { covered: [{ file: 'e2e/journeys/02-look.spec.ts' }], gaps: [{ what: '对齐没有断言', accepted: '人看得出来' }] },
        staging: { na: '外观不随部署变' },
        real: { na: '不经过模型' },
        host: { manual: '维护者对照设计稿看' },
      },
    },
  ],
};
const FILES = {
  'e2e/journeys/01-chat.spec.ts': 'test("chat")',
  'e2e/journeys/02-look.spec.ts': 'test("look")',
  'scripts/accept.sh': 'chat_step\nother_step\n',
  'docs/accept.md': '# 验收',
  'deploy/prompts/patrol.txt': '看一遍',
};
const REPO = {
  queueIds: ['遗留 1180', 'chain-real'],
  fileText: (file) => FILES[file],
  listDir: (dir) => Object.keys(FILES).filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1)),
};

/** The problems of TABLE after `change` edited a copy of it; `chat` and `look` are its journeys' layers. */
function broken(change, repo = REPO) {
  const table = structuredClone(TABLE);
  change(table, table.journeys[0].layers, table.journeys[1].layers);
  return lintJourneys(table, repo);
}
/** Exactly one problem, and it says what `pattern` says. */
function only(problems, pattern) {
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], pattern);
}

test('a well-formed table passes', () => {
  assert.deepEqual(lintJourneys(TABLE, REPO), []);
});

test('the miss of 2026-12-23: a journey handed to the host with no staging scenario is red', () => {
  const missing = /journey console-look, host: handed to the host with no staging scenario.*\(dev-loop §2\.3\)/;
  // Written down as a gap with a task, it is still a person who tries it first.
  only(broken((t, chat, look) => (look.staging = { gaps: [{ what: '没有场景', task: 'chain-real', gate: true }] })), missing);
  only(
    broken((t, chat) => (chat.staging = { gaps: [{ what: '没有场景', task: 'chain-real' }] })),
    /journey chat, host: handed to the host with no staging scenario/, // `covered` on the host, not only `manual`
  );
  // Not on the host yet: the gap is all there is to say.
  assert.deepEqual(
    broken((t, chat, look) => {
      look.staging = { gaps: [{ what: '没有场景', task: 'chain-real' }] };
      look.host = { gaps: [{ what: '没上过主机', accepted: '下一轮' }] };
    }),
    [],
  );
});

test('a staging scenario that is not in the repository is not one', () => {
  const problems = broken((t, chat) => (chat.staging = { covered: [{ file: 'scripts/gone.sh' }] }));
  assert.equal(problems.length, 2, problems.join('\n'));
  assert.match(problems[0], /journey chat, staging: covered by scripts\/gone\.sh, which is not a file/);
  assert.match(problems[1], /journey chat, host: handed to the host with no staging scenario/);
  // One entry that holds is enough for the host; the other one is still named.
  only(broken((t, chat) => chat.staging.covered.push({ file: 'scripts/gone.sh' })), /covered by scripts\/gone\.sh/);
});

test('the table itself: schema, and nothing passes on an empty sample', () => {
  only(broken((t) => (t.schema = 2)), /"schema" must be 1/);
  only(broken((t) => (t.journeys = []), { ...REPO, listDir: undefined }), /at least one journey/);
  for (const nothing of [undefined, null, [], {}, 'x', { schema: 1, journeys: [null], mustPlace: [] }]) {
    assert.ok(lintJourneys(nothing, REPO).length > 0);
  }
});

test('a journey has a unique kebab-case id, a name and exactly the four layers', () => {
  only(broken((t) => (t.journeys[1].id = 'chat')), /journey chat: the id is used twice/);
  for (const id of ['Chat', 'chat_1', 'chat-', '对话', '']) {
    only(broken((t) => (t.journeys[0].id = id)), /every journey needs a kebab-case "id"/);
  }
  only(broken((t) => delete t.journeys[0].id), /every journey needs a kebab-case "id"/);
  only(broken((t) => (t.journeys[0].name = ' ')), /journey chat: "name" must not be empty/);
  for (const layer of LAYERS) {
    // Named once: a missing staging cell is not reported a second time through the host's.
    const gone = broken((t, chat, look) => delete look[layer], { ...REPO, listDir: undefined });
    only(gone, new RegExp(`journey console-look: layer "${layer}" is missing`));
    only(broken((t, chat, look) => (look[layer] = '没有'), { ...REPO, listDir: undefined }), new RegExp(`layer "${layer}" is missing`));
  }
  only(broken((t, chat) => (chat.prod = { na: '没有这一层' })), /journey chat: unknown layer "prod" \(the layers are pr \/ staging \/ real \/ host\)/);
});

test('a cell: `na` with its reason alone, or at least one of covered, gaps and manual', () => {
  only(broken((t, chat, look) => (look.real.na = '')), /journey console-look, real: "na" says why the layer does not apply/);
  only(
    broken((t, chat, look) => (look.real.gaps = [{ what: 'x', accepted: 'y' }])),
    /journey console-look, real: "na" stands alone, so it cannot also have "gaps"/,
  );
  only(broken((t, chat) => (chat.real = {})), /journey chat, real: the cell says nothing/);
  only(broken((t, chat) => (chat.real.gaps = [])), /journey chat, real: "gaps" must be a non-empty list/);
  only(broken((t, chat) => (chat.real = { covered: [] })), /journey chat, real: "covered" must be a non-empty list/);
  only(broken((t, chat) => (chat.real.gaps = '没有')), /journey chat, real: "gaps" must be a non-empty list/);
  only(broken((t, chat) => (chat.real.note = 'x')), /journey chat, real: unknown key "note"/);
});

test('`manual` is what a person does on the host, and nowhere else', () => {
  only(broken((t, chat) => (chat.real.manual = '维护者看')), /journey chat, real: "manual" is for the host layer only/);
  only(broken((t, chat, look) => (look.host.manual = '')), /journey console-look, host: "manual" says what a person does/);
  assert.deepEqual(broken((t, chat) => (chat.host.manual = '维护者看')), []);
});

test('a covered entry names a file of the repository that has the literal', () => {
  only(broken((t, chat) => (chat.host.covered[0].file = 'docs/gone.md')), /journey chat, host: covered by docs\/gone\.md, which is not a file of the repository/);
  only(broken((t, chat) => (chat.real.covered = [{ file: 'scripts/accept.sh', has: 'real_step' }])), /journey chat, real: covered by scripts\/accept\.sh, which does not contain "real_step"/);
  only(broken((t, chat) => (chat.real.covered = [{ has: 'chat_step' }])), /journey chat, real: every "covered" entry names a "file"/);
  only(broken((t, chat) => (chat.real.covered = [{ file: 'scripts/accept.sh', has: '' }])), /"has" must be a non-empty literal when given/);
  only(broken((t, chat) => (chat.host.covered[0].step = 'x')), /journey chat, host, covered by docs\/accept\.md: unknown key "step"/);
});

test('a gap says what is missing, and the queued task that closes it or why it is left open', () => {
  const gap = (change) => broken((t, chat) => change(chat.staging.gaps[0]));
  const at = 'journey chat, staging, gap "三个对话同时发"';
  only(gap((g) => delete g.what), /journey chat, staging: a gap needs a "what"/);
  only(gap((g) => (g.task = '遗留 1')), new RegExp(`${at}: task "遗留 1" is in no lane's queue \\(docs/state/stage\\.json\\)`));
  only(gap((g) => (g.accepted = '以后再说')), new RegExp(`${at}: name either the "task" that closes it or, in "accepted", why`));
  only(broken((t, chat) => delete chat.real.gaps[0].task), /gap "还没跑过真实模型": name either the "task"/);
  only(broken((t, chat, look) => (look.pr.gaps[0].accepted = '')), /"accepted" says why it is left open/);
  only(broken((t, chat) => (chat.real.gaps = ['没有'])), /journey chat, real: a gap must be an object/);
  only(gap((g) => (g.owner = 'C')), new RegExp(`${at}: unknown key "owner"`));
  only(broken((t) => t, { ...REPO, queueIds: ['chain-real'] }), /task "遗留 1180" is in no lane's queue/);
});

test('`gate` is true or left out, and only on a gap that a task closes', () => {
  for (const gate of [false, 'yes', 1, null]) {
    only(broken((t, chat) => (chat.staging.gaps[0].gate = gate)), /gap "三个对话同时发": "gate" is true or left out/);
  }
  only(broken((t, chat, look) => (look.pr.gaps[0].gate = true)), /gap "对齐没有断言": a "gate" gap is closed before the next host upgrade, so it needs a "task"/);
});

test('`by` says who took a decision and on which day', () => {
  const by = '协调线程 2026-12-25';
  assert.deepEqual(
    broken((t, chat, look) => {
      look.real.by = by;
      look.pr.gaps[0].by = by;
    }),
    [],
  );
  only(broken((t, chat, look) => (look.real.by = '协调线程')), /journey console-look, real: "by" says who decided it and on which day/);
  only(broken((t, chat, look) => (look.pr.gaps[0].by = '')), /gap "对齐没有断言": "by" says who decided it/);
  only(broken((t, chat) => (chat.staging.gaps[0].by = by)), /gap "三个对话同时发": "by" says who decided an "na" or an "accepted", and there is none/);
  only(broken((t, chat) => (chat.pr.by = by)), /journey chat, pr: "by" says who decided an "na" or an "accepted", and there is none/);
});

test('against the base: a new decision names who took it, and a gap does not just go', () => {
  /** What the guard says of TABLE after `change`, held to TABLE; `*` marks what the label lets through. */
  const changes = (change, was = TABLE) => {
    const now = structuredClone(TABLE);
    change(now, now.journeys[0].layers, now.journeys[1].layers);
    return tableChanges(was, now).map(({ line, allowed }) => `${allowed ? '* ' : ''}${line}`);
  };
  const by = '协调线程 2026-12-25';
  assert.deepEqual(changes(() => {}), []); // the decisions that were there before `by` stay as they are
  // Closed by what covers it, moved to another task, or put into other words.
  assert.deepEqual(changes((t, chat) => (chat.real = { covered: [{ file: 'docs/accept.md' }] })), []);
  assert.deepEqual(changes((t, chat) => Object.assign(chat.staging.gaps[0], { task: 'chain-real', what: '还差两个对话' })), []);
  // A decision, with and without `by`; an old one with a new reason is a new one.
  only(changes((t, chat) => (chat.real = { na: '不跑' })), /^journey chat, real: a new "na" is a decision/);
  only(changes((t, chat) => (chat.real.gaps = [{ what: 'x', accepted: '不补' }])), /^journey chat, real: a new "accepted" \(x\) is a decision/);
  only(changes((t, chat, look) => (look.staging.na = '另一个理由')), /^journey console-look, staging: a new "na"/);
  assert.deepEqual(changes((t, chat) => (chat.real = { na: '不跑', by })), []);
  assert.deepEqual(changes((t, chat) => (chat.staging.gaps = [{ what: 'x', accepted: '不补', by }])), []);
  only(changes((t) => t.journeys.push({ id: 'new', name: '新', layers: { ...t.journeys[1].layers, pr: { covered: [{ file: 'x' }] }, real: { na: '不跑', by } } })), /^journey new, staging: a new "na"/);
  // Gone with nothing said: what no review seat would see.
  assert.deepEqual(changes((t, chat) => delete chat.staging.gaps), [
    '* journey chat, staging: a gap that a task was to close is gone, and nothing new in "covered" and no decision says why',
    '* journey chat, staging: the "gate" of a gap is gone, and nothing new in "covered" and no decision says why',
  ]);
  only(changes((t, chat) => delete chat.staging.gaps[0].gate), /^\* journey chat, staging: the "gate" of a gap is gone/);
  assert.deepEqual(changes((t) => t.journeys.shift()), ['* journey chat: dropped from the table']);
});

test('mustPlace: every file of a listed directory with the suffix is in some journey', () => {
  const withFile = (name) => ({ ...REPO, listDir: (dir) => [...REPO.listDir(dir), ...(dir === 'e2e/journeys' ? [name] : [])] });
  only(broken(() => {}, withFile('24-new.spec.ts')), /mustPlace: e2e\/journeys\/24-new\.spec\.ts is in no journey's "covered"/);
  assert.deepEqual(broken(() => {}, withFile('helpers.ts')), []);
  // Any journey and any layer places it.
  assert.deepEqual(
    broken((t, chat) => {
      chat.real.covered = chat.pr.covered;
      chat.pr = { na: '每个 PR 不跑' };
    }),
    [],
  );
  // Nothing to look at is not a pass: no list, an empty one, a directory that was renamed, a suffix nothing has.
  only(broken((t) => delete t.mustPlace), /"mustPlace" must be a non-empty list/);
  only(broken((t) => (t.mustPlace = [])), /"mustPlace" must be a non-empty list/);
  only(broken((t) => (t.mustPlace[1].dir = 'deploy/old-prompts')), /mustPlace deploy\/old-prompts: no file there ends in \.txt, so it checks nothing/);
  only(broken((t) => (t.mustPlace[1].suffix = '.md')), /mustPlace deploy\/prompts: no file there ends in \.md/);
  for (const key of ['dir', 'suffix']) only(broken((t) => (t.mustPlace[1][key] = '')), /every "mustPlace" entry needs a "dir" and a "suffix"/);
  only(broken((t) => (t.mustPlace[1].sufix = 'x')), /mustPlace deploy\/prompts: unknown key "sufix"/);
});

test('without the readers of a checkout only the rules that look into it are left out', () => {
  const { queueIds } = REPO;
  const change = (t, chat) => {
    chat.staging.covered[0] = { file: 'scripts/gone.sh', has: 'x' };
    chat.pr.covered[0].file = 'e2e/gone.spec.ts';
  };
  assert.deepEqual(broken(change, { queueIds }), []);
  assert.equal(broken(change).length, 4); // two files, the host behind one of them, and a spec nobody names
  only(broken((t, chat) => (chat.staging = { gaps: [{ what: 'x', accepted: 'y' }] }), { queueIds }), /no staging scenario/);
  only(broken((t) => (t.mustPlace[0].dir = ''), { queueIds }), /every "mustPlace" entry/);
});

test('openGaps: every gap in the order of the table, flat, with its journey and layer', () => {
  assert.deepEqual(openGaps(TABLE), [
    { journey: 'chat', name: '登录、对话、回答', layer: 'staging', what: '三个对话同时发', task: '遗留 1180', accepted: undefined, gate: true },
    { journey: 'chat', name: '登录、对话、回答', layer: 'real', what: '还没跑过真实模型', task: 'chain-real', accepted: undefined, gate: false },
    { journey: 'console-look', name: '控制台外观', layer: 'pr', what: '对齐没有断言', task: undefined, accepted: '人看得出来', gate: false },
  ]);
  for (const nothing of [undefined, null, {}, { journeys: [null, {}, { layers: { pr: { na: 'x' } } }] }]) assert.deepEqual(openGaps(nothing), []);
});

test('checkout: a missing file has no text, a directory is not a file, a missing directory is empty', () => {
  assert.match(checkout.fileText('scripts/guards/journeys.test.mjs'), /a missing file has no text/);
  assert.equal(checkout.fileText('scripts/guards/no-such-guard.mjs'), undefined);
  assert.equal(checkout.fileText('scripts/guards'), undefined);
  assert.ok(checkout.listDir('scripts/guards').includes('journeys.mjs'));
  assert.ok(!checkout.listDir('scripts').includes('guards')); // files only
  assert.deepEqual(checkout.listDir('scripts/no-such-directory'), []);
});

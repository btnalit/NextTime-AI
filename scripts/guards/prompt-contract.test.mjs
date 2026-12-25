// scripts/guards/prompt-contract.test.mjs — a small test of the prompt-contract guard's own
// detectors (docs/development-tasks.md S5.4 deliverable 2: "要有自检... 并证明它能抓住一个故意写错的
// 工具名"). Exercises the pure functions `prompt-contract.mjs` exports directly, not a full repo
// scan — `node scripts/guards/prompt-contract.mjs` (or `pnpm ci:guards`) is the end-to-end run
// against the real `ontology/*.yaml`; this is the fast, isolated unit layer under it, same split
// `vocabulary.test.mjs`/`vocabulary.mjs` already establish.
//
// Usage: node --test scripts/guards/prompt-contract.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADMIN_CEILING_FOR_ITS_WORKERS,
  ADMIN_CEILING_REACHED_BY_PROJECTION,
  ALLOWED_NON_TOOL_WORDS,
  GATE_PLACEHOLDER,
  GOAL_UPDATE_FIELD_WORDS,
  PROPOSE_GOAL_REFUSAL_CODES,
  PROPOSE_GOAL_SCHEMA_WORDS,
  PROPOSE_TRIGGER_REFUSAL_CODES,
  PROPOSE_TRIGGER_SCHEMA_WORDS,
  candidateIdentifier,
  checkAdminToolsWithinCeiling,
  checkConditionalOpsRunner,
  checkEmptyFindGuidance,
  checkGoalChangeWords,
  checkGoalGuidance,
  checkGoalUpdateWords,
  checkGraphQuestionGuidance,
  checkPrecedentPolarityWords,
  checkPromptFile,
  checkProposeGoalDescription,
  checkProposeGoalWords,
  checkProposeTriggerWords,
  checkReplyLanguageDirective,
  connectorPresetWords,
  extractBacktickSpans,
  extractCandidateIdentifiers,
  extractStringArrayLiteral,
  goalChangeWordsInContext,
  jsonSchemaWords,
  latestPackVersionDirs,
  packFileFix,
} from './prompt-contract.mjs';

test('candidateIdentifier', async (t) => {
  await t.test('accepts a bare identifier', () => {
    assert.equal(candidateIdentifier('factsToAssert'), 'factsToAssert');
  });
  await t.test('accepts the structural gate placeholder', () => {
    assert.equal(candidateIdentifier(GATE_PLACEHOLDER), GATE_PLACEHOLDER);
  });
  await t.test('extracts the leading name from a call-signature example', () => {
    assert.equal(
      candidateIdentifier('invoke_worker(definition@version, input, gates=[...])'),
      'invoke_worker',
    );
    assert.equal(candidateIdentifier('request_connection(kind, target)'), 'request_connection');
  });
  await t.test('rejects a hyphenated word (not an identifier shape)', () => {
    assert.equal(candidateIdentifier('ops-runner'), null);
  });
  await t.test('rejects prose spans (spaces, braces, colons)', () => {
    assert.equal(candidateIdentifier('{status: pending_approval, simulated}'), null);
    assert.equal(candidateIdentifier('await_decision=false'), null);
    assert.equal(candidateIdentifier('two words'), null);
  });
});

test('extractBacktickSpans', async (t) => {
  await t.test('extracts every span, in order, duplicates kept', () => {
    assert.deepEqual(extractBacktickSpans('call `foo` then `bar`, or `foo` again'), [
      'foo',
      'bar',
      'foo',
    ]);
  });
  await t.test('returns an empty array when there are no backticks', () => {
    assert.deepEqual(extractBacktickSpans('plain prose, no code spans'), []);
  });
});

test('extractCandidateIdentifiers', async (t) => {
  await t.test('drops prose spans and de-duplicates candidates', () => {
    assert.deepEqual(
      extractCandidateIdentifiers(
        'Call `report_result` once. `report_result` again. Not `{a, b}` and not `ops-runner`.',
      ),
      ['report_result'],
    );
  });
});

test('extractStringArrayLiteral', async (t) => {
  await t.test(
    'extracts string entries, ignoring comment lines even with a stray apostrophe',
    () => {
      const fixture = [
        'const ENTRY_TOOL_CAPABILITY_NAMES = [',
        "  // a comment with an apostrophe's stray quote and a 'quoted word' inside a comment",
        "  'get_object',",
        "  'traverse',",
        '] as const;',
      ].join('\n');
      assert.deepEqual(extractStringArrayLiteral(fixture, 'ENTRY_TOOL_CAPABILITY_NAMES'), [
        'get_object',
        'traverse',
      ]);
    },
  );
  await t.test('throws a clear error when the constant is not found', () => {
    assert.throws(
      () => extractStringArrayLiteral('const OTHER = [];', 'MISSING_NAME'),
      /could not find/,
    );
  });
});

test('checkPromptFile', async (t) => {
  const toolSet = new Set(['report_result', GATE_PLACEHOLDER]);
  const allowed = new Set(['context']);

  await t.test(
    'a clean prompt (every backtick word is a tool, a placeholder, or allow-listed) has no violations',
    () => {
      const prompt =
        'Each `<gate>.<op>` tool is observe- or execute-class. When done, call `report_result`. ' +
        'The result arrives via `context` on a later turn.';
      assert.deepEqual(checkPromptFile('fixture.yaml', prompt, toolSet, allowed), []);
    },
  );

  await t.test(
    'catches a deliberately wrong/fabricated tool name (the H2 regression shape) — proves this guard bites',
    () => {
      // Deliberately bad sample built in-memory, per the task's own instruction — never by editing
      // a real ontology/*.yaml file for this test.
      const badPrompt = 'Read first — `describe_operations` shows which is which.';
      const violations = checkPromptFile('fixture.yaml', badPrompt, toolSet, allowed);
      assert.equal(violations.length, 1);
      assert.match(violations[0], /describe_operations/);
      assert.match(violations[0], /neither a tool this mode registers nor an allow-listed word/);
    },
  );

  await t.test('catches a stale result-contract key (the H1 regression shape)', () => {
    const contractKeys = new Set(['summary', 'factsToAssert']);
    const combined = new Set([...toolSet, ...contractKeys]);
    const badPrompt = 'Report `facts_to_assert` as part of the result.';
    const violations = checkPromptFile('fixture.yaml', badPrompt, combined, allowed);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /facts_to_assert/);
  });

  await t.test(
    'leftover 43: a Worker prompt naming the human-only get_action as a tool is caught, while the allow-listed actionRequestId field name passes',
    () => {
      const contractKeys = new Set(['summary', 'findings']);
      const combined = new Set([...toolSet, ...contractKeys]);
      const opsRunnerAllowed = ALLOWED_NON_TOOL_WORDS['ontology/ops-runner.yaml'];
      // The tempting wording — a Worker Handle cannot call get_action (channel human, operator).
      const badPrompt = 'Before `report_result`, poll `get_action` on any pending request.';
      const violations = checkPromptFile('fixture.yaml', badPrompt, combined, opsRunnerAllowed);
      assert.equal(violations.length, 1);
      assert.match(violations[0], /get_action/);
      // The contract the real prompt uses instead: cite the id, defer to the ActionRequest.
      const goodPrompt =
        'Cite each request’s `actionRequestId` in `summary` — its outcome is determined by the ' +
        'ActionRequest’s status; a `pending_approval` request is never "failed".';
      assert.deepEqual(checkPromptFile('fixture.yaml', goodPrompt, combined, opsRunnerAllowed), []);
    },
  );

  await t.test('a call-signature example resolves to its leading tool name', () => {
    const withInvoke = new Set([...toolSet, 'invoke_worker']);
    const prompt =
      'Then `invoke_worker(definition@version, input, gates=[...])` — this issues a Handle.';
    assert.deepEqual(checkPromptFile('fixture.yaml', prompt, withInvoke, allowed), []);
  });
});

// S8 W2-K1 (leftover 72 / audit B2, B8, R9): the three entry-prompt content rules. A minimal
// fixture prompt carrying every required phrase for all three rules, built in-memory per this
// task's own instruction (never by editing the real ontology/entry-agent.yaml for a test) — each
// `it` below removes one rule's phrase to prove the corresponding checker bites, the same
// "deliberately bad sample" shape `checkPromptFile`'s own tests above already use.
const GOOD_ENTRY_FIXTURE_PROMPT = [
  'Find a means with `find_operations`, `find_workers`, `find_procedures`.',
  'If all three return nothing usable, tell the user this workspace has no published Worker and',
  'no gate they are granted and enabled for — name the three prerequisites as owner/operator',
  'actions in the console. Never invent a capability, and never suggest editing a Handle’s scopes.',
  'If nothing more specific fits, check whether `find_workers` itself returned a general-purpose',
  '`ops-runner` WorkerDefinition — use it only then; do not assume it exists.',
  'Always answer in the language the user wrote their message in, including every intermediate',
  'status message. When you `invoke_worker` a Worker, tell it what language to write its result',
  'summary in.',
  'The injected Facts are never the whole graph: call `list_facts` and follow its `nextCursor`.',
  'If data is missing, say so plainly, and never present a partial answer as complete.',
  "When a later step needs an earlier one's result, propose it with `propose_goal`,",
  'the first time this work is done too. One delegated task is not a goal. Once the user confirms a goal in the console the platform runs it.',
  'It is achieved on its checks, never because a Worker says it is done; write each so it could',
  'come out false. Pass an `idempotencyKey`. Confirming and pausing are theirs — you cannot do any',
  'of them. Read progress with `list_goals`. Its milestones also reach you without asking.',
  "The Tasks a goal's steps run do not reach you.",
].join(' ');

test('checkEmptyFindGuidance', async (t) => {
  await t.test('a prompt carrying every required phrase has no violations', () => {
    assert.deepEqual(checkEmptyFindGuidance('fixture.yaml', GOOD_ENTRY_FIXTURE_PROMPT), []);
  });

  await t.test('catches a regressed prompt missing the empty-find guidance entirely', () => {
    const badPrompt = 'Find a means with `find_operations`, `find_workers`, `find_procedures`.';
    const violations = checkEmptyFindGuidance('fixture.yaml', badPrompt);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /every find_\* returned empty/);
    assert.match(violations[0], /"no published"/);
  });
});

test('checkConditionalOpsRunner', async (t) => {
  await t.test('a prompt carrying every required phrase has no violations', () => {
    assert.deepEqual(checkConditionalOpsRunner('fixture.yaml', GOOD_ENTRY_FIXTURE_PROMPT), []);
  });

  await t.test('catches a regressed prompt that promises ops-runner unconditionally', () => {
    const badPrompt = 'If nothing fits, use the general-purpose `ops-runner` WorkerDefinition.';
    const violations = checkConditionalOpsRunner('fixture.yaml', badPrompt);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /ops-runner mention is conditional/);
  });
});

test('checkReplyLanguageDirective', async (t) => {
  await t.test('a prompt carrying every required phrase has no violations', () => {
    assert.deepEqual(checkReplyLanguageDirective('fixture.yaml', GOOD_ENTRY_FIXTURE_PROMPT), []);
  });

  await t.test('catches a regressed prompt with no reply-language directive at all', () => {
    const badPrompt = 'Call `invoke_worker` to delegate a task.';
    const violations = checkReplyLanguageDirective('fixture.yaml', badPrompt);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /reply in the user.s own language/);
  });
});

test('checkGraphQuestionGuidance', async (t) => {
  await t.test('a prompt carrying every required phrase has no violations', () => {
    assert.deepEqual(checkGraphQuestionGuidance('fixture.yaml', GOOD_ENTRY_FIXTURE_PROMPT), []);
  });

  await t.test(
    'catches a regressed prompt that lets the agent answer from the recent sample',
    () => {
      const badPrompt =
        'Answer from the Relevant facts in your context; use `list_facts` if unsure.';
      const violations = checkGraphQuestionGuidance('fixture.yaml', badPrompt);
      assert.equal(violations.length, 1);
      assert.match(violations[0], /answer graph questions by enumerating/);
      assert.match(violations[0], /"say so plainly"/);
    },
  );
});

test('checkGoalGuidance', async (t) => {
  await t.test('a prompt carrying every required phrase has no violations', () => {
    assert.deepEqual(checkGoalGuidance('fixture.yaml', GOOD_ENTRY_FIXTURE_PROMPT), []);
  });

  await t.test('catches a prompt that lets a Worker’s word complete a goal', () => {
    const badPrompt = GOOD_ENTRY_FIXTURE_PROMPT.replace(
      'never because a Worker says it is done',
      'or when the Worker reports success',
    );
    const violations = checkGoalGuidance('fixture.yaml', badPrompt);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"never because a Worker says it is done"/);
  });

  await t.test('catches a prompt that sends one delegated task to a goal (#728 review)', () => {
    const badPrompt = GOOD_ENTRY_FIXTURE_PROMPT.replace(
      'One delegated task is not a goal.',
      'A write that needs an approval is a goal too.',
    );
    const violations = checkGoalGuidance('fixture.yaml', badPrompt);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"One delegated task is not a goal"/);
  });

  await t.test(
    'catches a prompt that delegates dependent steps the first time (legacy 1162)',
    () => {
      const badPrompt = GOOD_ENTRY_FIXTURE_PROMPT.replace(
        'the first time this work is done too.',
        'but the first time run it as a delegated task.',
      );
      const violations = checkGoalGuidance('fixture.yaml', badPrompt);
      assert.equal(violations.length, 1);
      assert.match(violations[0], /"the first time this work is done"/);
    },
  );
});

test('checkGoalGuidance — milestones (S11 GO5e-2)', async (t) => {
  await t.test("catches a prompt that has the agent follow a goal step's Task", () => {
    const badPrompt = GOOD_ENTRY_FIXTURE_PROMPT.replace(
      "The Tasks a goal's steps run do not reach you.",
      "Follow up each goal step's Task as you would your own.",
    );
    const violations = checkGoalGuidance('fixture.yaml', badPrompt);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"The Tasks a goal's steps run do not reach you"/);
  });
});

test('checkGoalUpdateWords', async (t) => {
  const shape = [
    'kind',
    'text',
    'goalRunId',
    'change',
    'status',
    'pauseReason',
    'heldByOwner',
    'outcome',
    'outcomeBasis',
    'cleanupPending',
    'revision',
  ];

  await t.test('no violations when every named field is in the content', () => {
    assert.deepEqual(checkGoalUpdateWords('fixture.yaml', new Set(shape)), []);
  });

  await t.test('catches a field the content no longer has', () => {
    const renamed = new Set(shape.filter((word) => word !== 'pauseReason'));
    renamed.add('pausedBecause');
    const violations = checkGoalUpdateWords('fixture.yaml', renamed);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"pauseReason"/);
    assert.ok(GOAL_UPDATE_FIELD_WORDS.has('pauseReason'));
  });
});

test('checkPrecedentPolarityWords', async (t) => {
  const polarities = new Set(['positive', 'negative', 'unverified']);

  await t.test('no violations when the prompt names every polarity in backticks', () => {
    const prompt = 'a polarity: `positive` (checked), `negative` (failed), `unverified` (said).';
    assert.deepEqual(checkPrecedentPolarityWords('fixture.yaml', prompt, polarities), []);
  });

  await t.test('catches a polarity the prompt never names', () => {
    const prompt = 'a polarity: `positive` (checked), `negative` (failed), unverified (said).';
    const violations = checkPrecedentPolarityWords('fixture.yaml', prompt, polarities);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"unverified"/);
  });
});

test('checkGoalChangeWords', async (t) => {
  const changes = goalChangeWordsInContext(['confirm', 'pause', 'release_hold', 'fail', 'propose']);

  await t.test('the proposal is no context item, so the prompt need not name it', () => {
    assert.deepEqual([...changes], ['confirm', 'pause', 'release_hold', 'fail']);
  });

  await t.test('no violations when every change is named in backticks', () => {
    const prompt = 'its `change` (`confirm`, `pause`, `release_hold`, `fail` — a platform error)';
    assert.deepEqual(checkGoalChangeWords('fixture.yaml', prompt, changes), []);
  });

  await t.test('catches a change the prompt only glosses in words', () => {
    const prompt = 'its `change` (`confirm`, `pause`, `release_hold`, stopped on a platform error)';
    const violations = checkGoalChangeWords('fixture.yaml', prompt, changes);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"fail"/);
  });
});

test('checkProposeGoalDescription', async (t) => {
  const good =
    "Propose a goal: a later step needs an earlier one's result. One delegated task stays invoke_worker, even a write that needs an approval.";

  await t.test('a description keeping both halves of the line has no violations', () => {
    assert.deepEqual(checkProposeGoalDescription('capabilities.ts', good), []);
  });

  await t.test('catches a description that widens goals to any approval or system', () => {
    const widened =
      'Propose a goal for more than one system, or waiting on an approval. Use it instead of invoke_worker.';
    const violations = checkProposeGoalDescription('capabilities.ts', widened);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"One delegated task stays invoke_worker"/);
    assert.match(violations[0], /: the description is missing/);
  });
});

test('checkProposeGoalWords', async (t) => {
  const schema = {
    type: 'object',
    properties: {
      statement: { type: 'string' },
      fromProcedure: { type: 'object', properties: { procedureId: { type: 'string' } } },
      idempotencyKey: { type: 'string' },
      precedents: { type: 'array' },
      plan: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: {},
                input: {},
                dependsOn: {},
                bindings: {},
                outputSchema: {},
              },
            },
          },
          deliverable: { type: 'object', properties: { step: {}, field: {} } },
          acceptance: {
            type: 'array',
            items: {
              anyOf: [
                { properties: { kind: { const: 'observe_predicate' } } },
                { properties: { kind: { const: 'observe_absent' } } },
                { properties: { kind: { const: 'fact_predicate' } } },
                { properties: { kind: { type: 'string', enum: ['requester_confirm'] } } },
                {
                  properties: {
                    kind: { const: 'review' },
                    subjects: {},
                    criteria: {
                      type: 'array',
                      items: { properties: { key: {}, description: {}, weight: {} } },
                    },
                    passAt: {},
                  },
                },
              ],
            },
          },
        },
      },
    },
  };
  const description = 'refused: invalid_params, credentials_in_text, proposed_goal_limit';

  await t.test('jsonSchemaWords collects property names and const / enum values', () => {
    const words = jsonSchemaWords(schema);
    for (const word of PROPOSE_GOAL_SCHEMA_WORDS) assert.ok(words.has(word), word);
    assert.ok(words.has('statement'));
  });

  await t.test('no violations when every word and code is there', () => {
    assert.deepEqual(
      checkProposeGoalWords('fixture.yaml', jsonSchemaWords(schema), description),
      [],
    );
  });

  await t.test('catches a renamed field and a code the description no longer names', () => {
    const renamed = structuredClone(schema);
    const { dependsOn, ...stepFields } = renamed.properties.plan.properties.steps.items.properties;
    renamed.properties.plan.properties.steps.items.properties = { ...stepFields, after: dependsOn };
    const violations = checkProposeGoalWords(
      'fixture.yaml',
      jsonSchemaWords(renamed),
      'refused: invalid_params, credentials_in_text',
    );
    assert.equal(violations.length, 2);
    assert.match(violations[0], /"dependsOn"/);
    assert.match(violations[1], /"proposed_goal_limit"/);
    assert.ok(PROPOSE_GOAL_REFUSAL_CODES.has('proposed_goal_limit'));
  });
});

test('checkProposeTriggerWords', async (t) => {
  const schema = {
    type: 'object',
    properties: {
      triggerId: { type: 'string' },
      name: { type: 'string' },
      schedule: {
        anyOf: [
          { properties: { kind: { const: 'cron' }, expression: {}, timezone: {} } },
          { properties: { kind: { const: 'once' }, at: {}, timezone: {} } },
        ],
      },
      action: {
        anyOf: [
          { properties: { kind: { const: 'procedure' }, procedureId: {}, parameters: {} } },
          { properties: { kind: { const: 'prompt' }, text: {} } },
        ],
      },
      readOnly: {},
      budget: {},
    },
  };
  const description =
    'refused: invalid_params, credentials_in_text, trigger_proposal_pending, triggers_disabled, no_read_only_worker';

  await t.test('no violations when every word and code is there', () => {
    for (const word of PROPOSE_TRIGGER_SCHEMA_WORDS) {
      assert.ok(jsonSchemaWords(schema).has(word), word);
    }
    assert.deepEqual(
      checkProposeTriggerWords('fixture.yaml', jsonSchemaWords(schema), description),
      [],
    );
  });

  await t.test('catches a renamed kind and a code the description no longer names', () => {
    const renamed = structuredClone(schema);
    renamed.properties.action.anyOf[1].properties.kind = { const: 'sentence' };
    const violations = checkProposeTriggerWords(
      'fixture.yaml',
      jsonSchemaWords(renamed),
      description.replace(', trigger_proposal_pending', ''),
    );
    assert.equal(violations.length, 2);
    assert.match(violations[0], /"prompt" is named as a propose_trigger field or kind/);
    assert.match(violations[1], /"trigger_proposal_pending".*PROPOSE_TRIGGER_REFUSAL_CODES/);
    assert.ok(PROPOSE_TRIGGER_REFUSAL_CODES.has('trigger_proposal_pending'));
  });
});

// Legacy 969: the newest version of each pack, checked in worker mode.
test('latestPackVersionDirs', async (t) => {
  await t.test("takes each pack's highest version directory, in name order", () => {
    const latest = latestPackVersionDirs();
    assert.ok(latest.length > 0);
    const names = latest.map((entry) => entry.name);
    assert.deepEqual(names, [...names].sort());
    for (const entry of latest) {
      assert.equal(entry.dir, `packs/${entry.name}/${entry.version}`);
      assert.ok(Number.isInteger(entry.version) && entry.version > 0);
    }
    const opsBase = latest.find((entry) => entry.name === 'ops-base');
    assert.ok(opsBase && opsBase.version >= 4, 'ops-base v4 corrected the Skill (legacy 969)');
  });
  await t.test('a missing packs directory is no packs', () => {
    assert.deepEqual(latestPackVersionDirs('no-such-directory'), []);
  });
});

test('connectorPresetWords', async (t) => {
  await t.test('names every Operation and each of its parameters', () => {
    const words = connectorPresetWords([
      {
        name: 'retrieve',
        params_schema: { type: 'object', properties: { question: {}, dataset_ids: {} } },
      },
      { name: 'kb.list', params_schema: { type: 'object', properties: { page: {} } } },
      { name: 'document.parse' },
    ]);
    assert.deepEqual([...words].sort(), [
      'dataset_ids',
      'document.parse',
      'kb.list',
      'page',
      'question',
      'retrieve',
    ]);
  });
  await t.test('anything but an array is no words', () => {
    assert.deepEqual([...connectorPresetWords(undefined)], []);
    assert.deepEqual([...connectorPresetWords({ name: 'retrieve' })], []);
  });
  await t.test(
    'a Skill naming a graph tool fails in worker mode, its connector’s Operation passes',
    () => {
      const workerTools = new Set([GATE_PLACEHOLDER, 'report_result', 'summary']);
      const allowed = new Set([
        ...ALLOWED_NON_TOOL_WORDS['ontology/ops-runner.yaml'],
        ...connectorPresetWords([{ name: 'retrieve', params_schema: { properties: { q: {} } } }]),
      ]);
      const skill =
        'Call `retrieve` with `q`, then `report_result` with `summary`; `search` the graph first.';
      const violations = checkPromptFile('packs/x/1/skills/s.md', skill, workerTools, allowed);
      assert.equal(violations.length, 1);
      assert.match(violations[0], /^packs\/x\/1\/skills\/s\.md: backtick identifier "search"/);
    },
  );
  await t.test(
    'a pack file is told to fix the text or declare the connector, not to widen the allow-list it shares',
    () => {
      const workerTools = new Set([GATE_PLACEHOLDER, 'report_result']);
      const skill = 'Call `search` first.';
      const [pack] = checkPromptFile(
        'packs/x/1/skills/s.md',
        skill,
        workerTools,
        new Set(),
        packFileFix,
      );
      assert.match(pack, /list that connector under requires\.connectors in the pack's pack\.yaml/);
      assert.doesNotMatch(pack, /add "search" to ALLOWED_NON_TOOL_WORDS/);
      // A platform prompt keeps the allow-list hint: its path is a key there.
      const [platform] = checkPromptFile('ontology/ops-runner.yaml', skill, workerTools, new Set());
      assert.match(platform, /add "search" to ALLOWED_NON_TOOL_WORDS/);
    },
  );
});

test('ALLOWED_NON_TOOL_WORDS', async (t) => {
  await t.test('only covers the three known prompt files, each a Set', () => {
    assert.deepEqual(Object.keys(ALLOWED_NON_TOOL_WORDS).sort(), [
      'ontology/admin-agent.yaml',
      'ontology/entry-agent.yaml',
      'ontology/ops-runner.yaml',
    ]);
    for (const value of Object.values(ALLOWED_NON_TOOL_WORDS)) {
      assert.ok(value instanceof Set);
    }
  });
});

// S11 AA4c-2: admin mode's tools against the admin agent ceiling.
test('checkAdminToolsWithinCeiling', async (t) => {
  const ceiling = [
    'get_object',
    'propose_admin_proposal',
    ...ADMIN_CEILING_REACHED_BY_PROJECTION,
    ...ADMIN_CEILING_FOR_ITS_WORKERS,
  ];

  await t.test('passes when the tools are the ceiling minus what the projection reaches', () => {
    assert.deepEqual(
      checkAdminToolsWithinCeiling(['get_object', 'propose_admin_proposal'], ceiling),
      [],
    );
  });

  await t.test('catches a tool the Handle cannot call', () => {
    const violations = checkAdminToolsWithinCeiling(
      ['get_object', 'propose_admin_proposal', 'invoke_worker'],
      ceiling,
    );
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"invoke_worker", which is not on the admin agent ceiling/);
  });

  await t.test('catches a ceiling capability no tool reaches', () => {
    const violations = checkAdminToolsWithinCeiling(['get_object'], ceiling);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /"propose_admin_proposal" is on the admin agent ceiling/);
  });

  await t.test('catches observe_operation registered raw, or missing from the ceiling', () => {
    const raw = checkAdminToolsWithinCeiling(
      ['get_object', 'propose_admin_proposal', 'observe_operation'],
      ceiling,
    );
    assert.equal(raw.length, 1);
    assert.match(raw[0], /reached through the gate projection/);
    const missing = checkAdminToolsWithinCeiling(
      ['get_object', 'propose_admin_proposal'],
      [
        'get_object',
        'propose_admin_proposal',
        'observe_operation',
        ...ADMIN_CEILING_FOR_ITS_WORKERS,
      ],
    );
    assert.equal(missing.length, 1);
    assert.match(missing[0], /needs "list_allowed_operations"/);
  });

  // S11 AA5a-1; legacy 155 adds report_tool_calls
  await t.test(
    'catches report_task_result or report_tool_calls registered as a tool, or missing from the ceiling',
    () => {
      assert.deepEqual(
        [...ADMIN_CEILING_FOR_ITS_WORKERS],
        ['report_task_result', 'report_tool_calls'],
      );
      for (const name of ADMIN_CEILING_FOR_ITS_WORKERS) {
        const raw = checkAdminToolsWithinCeiling(
          ['get_object', 'propose_admin_proposal', name],
          ceiling,
        );
        assert.equal(raw.length, 1);
        assert.match(raw[0], /only for a Worker the admin agent starts/);
        const missing = checkAdminToolsWithinCeiling(
          ['get_object', 'propose_admin_proposal'],
          ceiling.filter((other) => other !== name),
        );
        assert.equal(missing.length, 1);
        assert.match(missing[0], new RegExp(`a Worker the admin agent starts needs "${name}"`));
      }
    },
  );
});

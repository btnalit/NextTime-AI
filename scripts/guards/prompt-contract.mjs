#!/usr/bin/env node
// scripts/guards/prompt-contract.mjs — S5.4 (docs/development-tasks.md S5.4; docs/retrospective-
// 2026-09-11.md §3.1 "教训": the fake-llm double never validated a tool's own schema shape, so a
// real-provider-breaking bug passed S2 for weeks — this guard closes the same class of gap one
// layer up, for the *prompt text itself*: a `systemPrompt` that names a tool the model cannot
// actually call, or a result-contract key that does not match the schema, drifted silently on main
// for weeks after H1/H2 in the 2026-09-09 prompt audit — nothing in CI checked it). Wired into
// `pnpm ci:guards` (root package.json), right after `vocabulary.mjs`.
//
// What it checks: every backtick-quoted identifier in each `ontology/*.yaml`'s `systemPrompt`
// string must be one of:
//   - the structural gate-tool placeholder `<gate>.<op>` (design doc §7.4/§9.3), or
//   - a tool that mode actually registers — entry: `ENTRY_TOOL_CAPABILITY_NAMES`
//     (packages/platform-extension/src/modes/entry.ts) intersected with the capability registry
//     (docs/contracts/capabilities.json); worker: the static `report_result` tool
//     (packages/platform-extension/src/modes/worker.ts's `REPORT_RESULT_TOOL_NAME`), or
//   - admin: `ADMIN_TOOL_CAPABILITY_NAMES` (packages/platform-extension/src/modes/admin.ts, S11
//     AA4c-2) intersected with the registry — itself checked against the kernel's admin agent
//     ceiling (`checkAdminToolsWithinCeiling`), or
//   - (ops-runner.yaml only) a `WorkerResultContractSchema` key (packages/shared/src/
//     worker-result.ts) — a Worker's prompt documents `report_result`'s param names, not a
//     separate callable tool, or
//   - an explicitly allow-listed non-tool word (`ALLOWED_NON_TOOL_WORDS` below), each with a short
//     reason — kept as short as the prompt text actually requires, never a way to silence this
//     guard wholesale.
//
// The newest version of every pack (`packs/<name>/<version>/`) is checked the same way, in worker
// mode: each Worker's `systemPrompt` and each Skill's Markdown, with the Operation and parameter
// names of the connector presets the pack requires (legacy 969, `loadPackPromptFiles`).
//
// Deliberately narrow extraction (`candidateIdentifier`): only a bare identifier, or a bare
// identifier immediately followed by `(` (a call-signature example like `` `invoke_worker(...)` ``
// — only the leading name is checked, not its argument list), is treated as a candidate at all.
// Prose spans (anything with a space, a hyphen, a colon, braces, …) are skipped outright — every
// real drift this task found (H1's `facts_to_assert`, H2's `describe_operations`) was a bare
// identifier, and a prose-parsing guard would need to be far more invasive for no proven benefit.
//
// Reads @nexttime/shared's *built* dist output (same convention `vocabulary.mjs` uses) — build it
// first if `dist/` is stale (`pnpm --filter @nexttime/shared build`, or `pnpm contract:snapshot`).
//
// Usage: node scripts/guards/prompt-contract.mjs

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function readRepoFile(relativePath) {
  return readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

// -------------------------------------------------------------------------------------------
// Backtick-identifier extraction — pure, no filesystem access, unit-testable in isolation
// (prompt-contract.test.mjs).
// -------------------------------------------------------------------------------------------

export const GATE_PLACEHOLDER = '<gate>.<op>';
const BAREWORD_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
const CALL_SIGNATURE_PATTERN = /^([A-Za-z][A-Za-z0-9_]*)\(/;

/** Classifies one backtick span's content into a candidate identifier worth checking, or `null`
 *  when it is prose/a code example this guard does not attempt to parse further — see this file's
 *  own header comment for why that narrow scope is sufficient. */
export function candidateIdentifier(span) {
  if (span === GATE_PLACEHOLDER) return GATE_PLACEHOLDER;
  if (BAREWORD_PATTERN.test(span)) return span;
  const callMatch = CALL_SIGNATURE_PATTERN.exec(span);
  if (callMatch) return callMatch[1];
  return null;
}

/** Extracts every backtick-quoted span from `text`, in order (a span never crosses a newline —
 *  every real usage in these prompts is a single-line inline code span). */
export function extractBacktickSpans(text) {
  const spans = [];
  const re = /`([^`\n]+)`/g;
  let match = re.exec(text);
  while (match) {
    spans.push(match[1]);
    match = re.exec(text);
  }
  return spans;
}

/** Every candidate identifier a `systemPrompt` string's backtick spans name (duplicates removed,
 *  in first-seen order) — spans `candidateIdentifier` classifies as `null` (prose/code examples)
 *  are dropped. */
export function extractCandidateIdentifiers(systemPrompt) {
  const out = [];
  const seen = new Set();
  for (const span of extractBacktickSpans(systemPrompt)) {
    const candidate = candidateIdentifier(span);
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

// -------------------------------------------------------------------------------------------
// Mode tool sets — sourced from the real code, not hand-duplicated, so this guard cannot drift
// from what a mode actually registers.
// -------------------------------------------------------------------------------------------

/**
 * Line-based extraction of a `const NAME = [...] as const;` string-array literal — comment lines
 * are stripped first (same convention `vocabulary.mjs`'s own `isCommentLine` uses), so a comment
 * that happens to contain an apostrophe (e.g. "entry-agent.yaml's own capabilities") is never
 * misread as a string literal. Static text parsing, not a TS loader — this guard runs as plain ESM
 * via `node`, same constraint `vocabulary.mjs`'s own header comment documents.
 */
export function extractStringArrayLiteral(source, constName) {
  const declRe = new RegExp(`${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`);
  const match = declRe.exec(source);
  if (!match) {
    throw new Error(`prompt-contract: could not find "${constName} = [...] as const" in source`);
  }
  const body = match[1]
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  const names = [];
  const stringRe = /'([^']+)'/g;
  let stringMatch = stringRe.exec(body);
  while (stringMatch) {
    names.push(stringMatch[1]);
    stringMatch = stringRe.exec(body);
  }
  return names;
}

/** worker mode's own static tool name (packages/platform-extension/src/modes/worker.ts's
 *  `REPORT_RESULT_TOOL_NAME`) — not a registry capability (it has no `CAPABILITY_REGISTRY` entry;
 *  its schema is `WorkerResultContractSchema`), so it is named directly here rather than sourced
 *  from the registry the way entry's tool set is. */
export const WORKER_REPORT_RESULT_TOOL_NAME = 'report_result';

function loadCapabilityRegistryNames() {
  const raw = readRepoFile('docs/contracts/capabilities.json');
  return new Set(JSON.parse(raw).map((entry) => entry.name));
}

async function loadSharedRegistry() {
  const distIndex = path.join(REPO_ROOT, 'packages', 'shared', 'dist', 'index.js');
  try {
    return await import(pathToFileURL(distIndex).href);
  } catch (err) {
    console.error(
      `prompt-contract: could not import ${distIndex} — build @nexttime/shared first (\`pnpm --filter @nexttime/shared build\`, or \`pnpm contract:snapshot\`).`,
    );
    throw err;
  }
}

async function loadModeToolSets() {
  const registryNames = loadCapabilityRegistryNames();

  const entrySource = readRepoFile('packages/platform-extension/src/modes/entry.ts');
  const entryCapabilityNames = extractStringArrayLiteral(
    entrySource,
    'ENTRY_TOOL_CAPABILITY_NAMES',
  );
  // "工具名必须 ∈ 注册表 ∩ 该模式实际注册的工具" (S5.4 design text): intersected with the registry —
  // in practice always a no-op (entry.ts's own buildCapabilityTool throws at runtime if a name in
  // ENTRY_TOOL_CAPABILITY_NAMES is missing from the registry), kept anyway for fidelity to that
  // wording and as a defensive check against this guard's own extraction going stale.
  const entryTools = new Set([
    GATE_PLACEHOLDER,
    ...entryCapabilityNames.filter((name) => registryNames.has(name)),
  ]);

  const workerTools = new Set([GATE_PLACEHOLDER, WORKER_REPORT_RESULT_TOOL_NAME]);

  // S11 AA4c-2: admin mode's static tools, and the admin agent ceiling they must stay inside.
  const adminCapabilityNames = extractStringArrayLiteral(
    readRepoFile('packages/platform-extension/src/modes/admin.ts'),
    'ADMIN_TOOL_CAPABILITY_NAMES',
  );
  const adminCeilingNames = extractStringArrayLiteral(
    readRepoFile('packages/kernel/src/governance/capability/handles.ts'),
    'ADMIN_AGENT_CEILING_CAPABILITY_NAMES',
  );
  const adminTools = new Set([
    GATE_PLACEHOLDER,
    ...adminCapabilityNames.filter((name) => registryNames.has(name)),
  ]);

  const shared = await loadSharedRegistry();
  const resultContractKeys = new Set(Object.keys(shared.WorkerResultContractSchema.shape));

  const proposeGoal = shared.getCapability('propose_goal');
  if (!proposeGoal) throw new Error('prompt-contract: propose_goal is missing from the registry');
  const proposeGoalSchemaWords = jsonSchemaWords(shared.toJsonSchema(proposeGoal.paramsSchema));

  const proposeTrigger = shared.getCapability('propose_trigger');
  if (!proposeTrigger) {
    throw new Error('prompt-contract: propose_trigger is missing from the registry');
  }
  const proposeTriggerSchemaWords = jsonSchemaWords(
    shared.toJsonSchema(proposeTrigger.paramsSchema),
  );

  const goalUpdate = shared.SystemMessageContentSchema.options.find(
    (option) => option.shape.kind.value === 'system.goal_update',
  );
  if (!goalUpdate) {
    throw new Error(
      'prompt-contract: system.goal_update is missing from SystemMessageContentSchema',
    );
  }
  const goalUpdateWords = new Set(Object.keys(goalUpdate.shape));
  const goalChangeWords = goalChangeWordsInContext(shared.GOAL_RUN_CHANGE_VALUES);
  const precedentPolarityWords = new Set(shared.GOAL_PRECEDENT_POLARITY_VALUES);

  return {
    entryTools,
    workerTools,
    adminTools,
    adminCapabilityNames,
    adminCeilingNames,
    resultContractKeys,
    proposeGoal: { schemaWords: proposeGoalSchemaWords, description: proposeGoal.description },
    proposeTrigger: {
      schemaWords: proposeTriggerSchemaWords,
      description: proposeTrigger.description,
    },
    goalUpdateWords,
    goalChangeWords,
    precedentPolarityWords,
  };
}

// -------------------------------------------------------------------------------------------
// S11 GO5e: the entry prompt's "Goals" section names `propose_goal`'s own fields and check kinds and
// the codes it refuses with. They are not tools, so instead of allow-listing them blind each is
// checked against `propose_goal` itself (the built shared registry): a field or check kind must be a
// property name or a `const` / `enum` value of its params schema, a refusal code must be named in
// its description. A rename on that side fails here, not in a real-model run.
// -------------------------------------------------------------------------------------------

export const PROPOSE_GOAL_SCHEMA_WORDS = new Set([
  'fromProcedure',
  'key',
  'input',
  'dependsOn',
  'bindings',
  'outputSchema',
  // A3: which step and field hold the text the goal hands its requester.
  'deliverable',
  'observe_predicate',
  'observe_absent',
  'fact_predicate',
  'requester_confirm',
  'idempotencyKey',
  'precedents',
  // S11 GO18: a review check and its fields.
  'review',
  'subjects',
  'description',
  'weight',
  'passAt',
]);

export const PROPOSE_GOAL_REFUSAL_CODES = new Set([
  'invalid_params',
  'credentials_in_text',
  'proposed_goal_limit',
]);

// C-006 TR3c: the entry prompt's "Scheduled tasks" section names `propose_trigger`'s own fields, its
// action and schedule kinds, and the codes it refuses with — checked against `propose_trigger` the
// same way.
export const PROPOSE_TRIGGER_SCHEMA_WORDS = new Set([
  'triggerId',
  'action',
  'prompt',
  'procedure',
  'budget',
  'schedule',
  'once',
]);

export const PROPOSE_TRIGGER_REFUSAL_CODES = new Set([
  'invalid_params',
  'credentials_in_text',
  'trigger_proposal_pending',
  'triggers_disabled',
  'no_read_only_worker',
]);

// S11 GO5e-2: the same section names the fields of a goal's milestone, the `system.goal_update`
// item that reaches a later turn's entry context. Checked against that schema in the built shared
// package (`SystemMessageContentSchema`'s `system.goal_update` variant) the same way.
export const GOAL_UPDATE_FIELD_WORDS = new Set([
  'goalRunId',
  'change',
  'status',
  'pauseReason',
  'heldByOwner',
  'outcome',
  'outcomeBasis',
]);

/** Every `change` a goal's milestone can carry into the entry context — every GoalRunChange but
 *  its proposal, which is no context item (`application/linkage/goal-consumer.ts`) — is named in
 *  the entry prompt in backticks, so the model reads each raw value it can see (#737 review). */
export function checkGoalChangeWords(relativePath, systemPrompt, changeWords) {
  const violations = [];
  for (const word of changeWords) {
    if (systemPrompt.includes(`\`${word}\``)) continue;
    violations.push(
      `${relativePath}: a goal's milestone can carry change "${word}" (GOAL_RUN_CHANGE_VALUES), but the prompt never names it — add it, in backticks, to the milestone paragraph's list of changes`,
    );
  }
  return violations;
}

/** S11 GO17: every polarity a goal precedent can carry (`GOAL_PRECEDENT_POLARITY_VALUES`) is named
 *  in the entry prompt in backticks, so the model reads each raw value `find_goal_precedents` and
 *  the entry context's Precedents give it. */
export function checkPrecedentPolarityWords(relativePath, systemPrompt, polarityWords) {
  const violations = [];
  for (const word of polarityWords) {
    if (systemPrompt.includes(`\`${word}\``)) continue;
    violations.push(
      `${relativePath}: a goal precedent can carry polarity "${word}" (GOAL_PRECEDENT_POLARITY_VALUES), but the prompt never names it — add it, in backticks, where the prompt says what the polarities mean`,
    );
  }
  return violations;
}

/** The GoalRunChange values a milestone in the entry context can carry. */
export function goalChangeWordsInContext(changeValues) {
  return new Set(changeValues.filter((value) => value !== 'propose'));
}

/** Every `GOAL_UPDATE_FIELD_WORDS` word is a property of the `system.goal_update` content. */
export function checkGoalUpdateWords(relativePath, schemaWords) {
  const violations = [];
  for (const word of GOAL_UPDATE_FIELD_WORDS) {
    if (schemaWords.has(word)) continue;
    violations.push(
      `${relativePath}: "${word}" is named as a field of a goal's milestone, but the system.goal_update content has no property of that name — fix the prompt and GOAL_UPDATE_FIELD_WORDS in scripts/guards/prompt-contract.mjs`,
    );
  }
  return violations;
}

/** Every property name, and every string `const` / `enum` value, anywhere in a JSON Schema. */
export function jsonSchemaWords(schema, out = new Set()) {
  if (Array.isArray(schema)) {
    for (const item of schema) jsonSchemaWords(item, out);
    return out;
  }
  if (schema === null || typeof schema !== 'object') return out;
  if (typeof schema.const === 'string') out.add(schema.const);
  if (Array.isArray(schema.enum)) {
    for (const value of schema.enum) if (typeof value === 'string') out.add(value);
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [name, child] of Object.entries(schema.properties)) {
      out.add(name);
      jsonSchemaWords(child, out);
    }
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key !== 'properties' && value && typeof value === 'object') jsonSchemaWords(value, out);
  }
  return out;
}

/** Every word of `words` is in the capability's params schema, and every code of `codes` in its
 *  description. `listName` is the prefix of the two lists' names here. */
function checkCapabilityWords(
  relativePath,
  capability,
  listName,
  words,
  codes,
  schemaWords,
  description,
) {
  const violations = [];
  for (const word of words) {
    if (schemaWords.has(word)) continue;
    violations.push(
      `${relativePath}: "${word}" is named as a ${capability} field or kind, but ${capability}'s params schema has no property or value of that name — fix the prompt and ${listName}_SCHEMA_WORDS in scripts/guards/prompt-contract.mjs`,
    );
  }
  for (const code of codes) {
    if (description.includes(code)) continue;
    violations.push(
      `${relativePath}: "${code}" is named as a code ${capability} refuses with, but ${capability}'s description never mentions it — fix the prompt and ${listName}_REFUSAL_CODES in scripts/guards/prompt-contract.mjs`,
    );
  }
  return violations;
}

/** Every `PROPOSE_GOAL_SCHEMA_WORDS` word is in `propose_goal`'s params schema, and every
 *  `PROPOSE_GOAL_REFUSAL_CODES` code in its description. */
export function checkProposeGoalWords(relativePath, schemaWords, description) {
  return checkCapabilityWords(
    relativePath,
    'propose_goal',
    'PROPOSE_GOAL',
    PROPOSE_GOAL_SCHEMA_WORDS,
    PROPOSE_GOAL_REFUSAL_CODES,
    schemaWords,
    description,
  );
}

/** C-006 TR3c: the same for `propose_trigger` and the "Scheduled tasks" section's words. */
export function checkProposeTriggerWords(relativePath, schemaWords, description) {
  return checkCapabilityWords(
    relativePath,
    'propose_trigger',
    'PROPOSE_TRIGGER',
    PROPOSE_TRIGGER_SCHEMA_WORDS,
    PROPOSE_TRIGGER_REFUSAL_CODES,
    schemaWords,
    description,
  );
}

// -------------------------------------------------------------------------------------------
// Per-file allow-list of non-tool backtick words. A word only needs to be here if
// `candidateIdentifier` classifies its backtick span as a bareword/call-signature AND it is
// neither a tool name for that file's mode nor (for ops-runner.yaml) a WorkerResultContractSchema
// key. Keep this list exactly as long as the prompt text requires — it is reviewed by hand, not a
// way to make an arbitrary tool-name typo pass.
// -------------------------------------------------------------------------------------------

export const ALLOWED_NON_TOOL_WORDS = {
  'ontology/entry-agent.yaml': new Set([
    'timeout', // invoke_worker's own `timeout` param, named for context — not a tool.
    'taskId', // a field of invoke_worker's own {taskId, status} result, not a tool.
    'reachability', // a field of each find_operations result item (console redesign M3).
    'direct', // reachability.status values, named so the agent can act on each —
    'via_worker', //   not tools.
    'unreachable',
    'not_granted', // reachability.reason values: the first missing condition the agent must
    'excluded_by_profile', //   name to the user — not tools.
    'excluded_by_policy',
    'no_worker',
    'no_published_operation',
    'disabled_by_platform', // reachability.reason value (production incident 2026-09-26) — not a tool.
    'suspended_by_platform', // reachability.reason value (legacy 675) — not a tool.
    'verify', // a Procedure step kind (packages/shared procedure.ts), named for S10 E1 — not a tool.
    'nextCursor', // the keyset cursor field of list_facts' result (wire conventions §3), not a tool.
    'makesGoal', // fields of each find_procedures result item (legacy 1175), not tools.
    'parameters',
    'steps',
    'stepsOmitted',
    // A capability a Worker may declare, named so the agent leaves it out of a step that only looks
    // (RS2) — the entry agent never holds it.
    'request_action',
    // RS2: on a baseline of `get_goal`'s `acceptance`, why the platform's look got no answer.
    'lastError',
  ]),
  'ontology/admin-agent.yaml': new Set([
    // S11 AA4c-2: the code `propose_admin_proposal` refuses an unchosen target with, named so the
    // agent recognizes it and tells its administrator — not a tool.
    'admin_proposal_target_not_chosen',
    // S11 AA5f: the field of propose_admin_proposal's Worker item that names the systems it acts
    // on, so the owner applying it can bind it to their gates of those — not a tool.
    'systems',
  ]),
  'ontology/ops-runner.yaml': new Set([
    'context', // the pi `context` event/injection mechanism, not a capability of this name.
    'executed', // an ActionRequest status value, not a tool.
    'pending_approval', // an ActionRequest/Task status value, not a tool.
    // Leftover 43: the field name the worker-mode gate tool prints in its `pending_approval`
    // result ("pending approval, actionRequestId <id>", modes/worker.ts) — the prompt tells the
    // Worker to cite it; not a tool. (`get_action` deliberately stays *un*-allow-listed: it is a
    // human-only capability a Worker Handle can never call, so a prompt naming it must fail here.)
    'actionRequestId',
  ]),
};

// -------------------------------------------------------------------------------------------
// Entry prompt-contract content rules (S8 W2-K1, leftover 72 / audit B2, B8, R9): three specific
// rules the entry `systemPrompt` text must state, each checked by a small set of stable required
// substrings — not full NLU, just specific enough that a future prose edit dropping the rule
// itself (not merely rewording it) is caught, the same "just specific enough to catch a real
// regression" scope the rest of this guard already follows for backtick identifiers. Each list is
// deliberately short and reviewed by hand, same convention ALLOWED_NON_TOOL_WORDS already uses.
// -------------------------------------------------------------------------------------------

/** Rule 1 — "every find_* returned empty": must tell the user plainly (no published Worker and/or
 *  no granted+enabled gate), name the three prerequisites as owner/operator console actions, and
 *  never invent a capability or suggest editing a Handle's scopes. */
const EMPTY_FIND_REQUIRED_PHRASES = [
  'find_operations',
  'find_workers',
  'find_procedures',
  'no published',
  'Worker',
  'granted',
  'enabled',
  'gate',
  'owner/operator',
  'console',
  'Never invent',
  'never suggest editing',
  'Handle',
];

/** Rule 2 — the ops-runner mention must be conditional on `find_workers` actually returning it,
 *  never a standing promise that one exists. */
const CONDITIONAL_OPS_RUNNER_REQUIRED_PHRASES = [
  'find_workers` itself returned',
  'ops-runner',
  'use it only then',
  'do not assume it exists',
];

/** Rule 3 — reply in the language the user wrote in, including intermediate status messages, and
 *  tell a delegated Worker to do the same for its result. */
const REPLY_LANGUAGE_REQUIRED_PHRASES = [
  'language the user wrote their message in',
  'intermediate status message',
  'invoke_worker',
  'language to write its result summary',
];

/** Rule 4 (real-model round 4, dependency_chat 0/10) — a graph question is answered by
 *  enumerating, not from the injected recency sample, and missing or partial data is said out
 *  loud rather than papered over. */
const GRAPH_QUESTION_REQUIRED_PHRASES = [
  'never the whole',
  'list_facts',
  'nextCursor',
  'say so plainly',
  'never present a partial answer as complete',
];

/** Checks one required-phrase list against `systemPrompt`, returning a violation naming every
 *  missing phrase (or `[]` when all are present). `ruleName` labels the violation so a failure
 *  names *which* of the three rules regressed, not just that "something" did; `subject` names
 *  the text checked (a tool description is not a systemPrompt). */
function checkRequiredPhrases(
  relativePath,
  ruleName,
  systemPrompt,
  requiredPhrases,
  subject = 'systemPrompt',
) {
  const missing = requiredPhrases.filter((phrase) => !systemPrompt.includes(phrase));
  if (missing.length === 0) return [];
  return [
    `${relativePath}: ${subject} is missing the "${ruleName}" rule (S8 W2-K1) — expected phrase(s) not found: ${missing.map((p) => JSON.stringify(p)).join(', ')}`,
  ];
}

/** Rule 1 (leftover 72 / audit B2): the "every find_* came back empty" guidance. */
export function checkEmptyFindGuidance(relativePath, systemPrompt) {
  return checkRequiredPhrases(
    relativePath,
    'every find_* returned empty',
    systemPrompt,
    EMPTY_FIND_REQUIRED_PHRASES,
  );
}

/** Rule 2 (leftover 72 / audit B2): the ops-runner mention must be conditional. */
export function checkConditionalOpsRunner(relativePath, systemPrompt) {
  return checkRequiredPhrases(
    relativePath,
    'ops-runner mention is conditional on find_workers returning it',
    systemPrompt,
    CONDITIONAL_OPS_RUNNER_REQUIRED_PHRASES,
  );
}

/** Rule 3 (leftover 72 / audit R9): reply in the user's own language. */
export function checkReplyLanguageDirective(relativePath, systemPrompt) {
  return checkRequiredPhrases(
    relativePath,
    'reply in the user’s own language',
    systemPrompt,
    REPLY_LANGUAGE_REQUIRED_PHRASES,
  );
}

/** Rule 4 (real-model round 4): graph questions are enumerated, and gaps are said out loud. */
export function checkGraphQuestionGuidance(relativePath, systemPrompt) {
  return checkRequiredPhrases(
    relativePath,
    'answer graph questions by enumerating, and say when data is missing',
    systemPrompt,
    GRAPH_QUESTION_REQUIRED_PHRASES,
  );
}

/** Rule 5 (S11 GO5e, plan §7.2 item 6) — a chain of dependent delegated steps is a goal, one
 *  delegated task is not (#728 review: a write that needs an approval, several gates or a long run
 *  is still one `invoke_worker`), and that holds the first time the work is done; it is achieved on
 *  checks, not a Worker's word; the person confirms it in the console (the agent cannot); a retry
 *  carries the same key. GO5e-2: its milestones reach a later turn by themselves, and its steps'
 *  Tasks do not reach the agent. */
const GOAL_GUIDANCE_REQUIRED_PHRASES = [
  'propose_goal',
  "a later step needs an earlier one's result",
  'One delegated task is not a goal',
  // Legacy 1162: dependent steps are a goal from the first run on, not once a Procedure exists.
  'the first time this work is done',
  'confirms a goal in the console',
  'never because a Worker says it is done',
  'could come out false',
  'idempotencyKey',
  'you cannot do any of them',
  'list_goals',
  // S11 GO5e-2: milestones arrive on their own; a step's Task is the goal's, not the agent's.
  'milestones also reach you without asking',
  "The Tasks a goal's steps run do not reach you",
];

/** Rule 5 (S11 GO5e): when to propose a goal and how to write checks a person can confirm. */
export function checkGoalGuidance(relativePath, systemPrompt) {
  return checkRequiredPhrases(
    relativePath,
    'propose a goal for work that outlives the conversation, with checks the person confirms',
    systemPrompt,
    GOAL_GUIDANCE_REQUIRED_PHRASES,
  );
}

/** Rule 5's half that reaches every workspace (S11 GO5e): `propose_goal`'s own description, sent
 *  with the tool whatever the workspace's entry prompt says, keeps the same line between a goal and
 *  one delegated task. */
const PROPOSE_GOAL_DESCRIPTION_REQUIRED_PHRASES = [
  "a later step needs an earlier one's result",
  'One delegated task stays invoke_worker',
];

export function checkProposeGoalDescription(relativePath, description) {
  return checkRequiredPhrases(
    relativePath,
    'propose_goal is for dependent steps, never for one delegated task',
    description,
    PROPOSE_GOAL_DESCRIPTION_REQUIRED_PHRASES,
    'the description',
  );
}

const ENTRY_PROMPT_CONTENT_CHECKS = [
  checkEmptyFindGuidance,
  checkConditionalOpsRunner,
  checkReplyLanguageDirective,
  checkGraphQuestionGuidance,
  checkGoalGuidance,
];

// -------------------------------------------------------------------------------------------
// S11 AA4c-2: admin mode registers what the admin agent's Handle may call, and nothing else. Its
// static tools are all on the kernel's ceiling (`ADMIN_AGENT_CEILING_CAPABILITY_NAMES`), and what
// the ceiling holds beyond them is exactly what the gate projection reaches for it — its own read
// (`list_allowed_operations`) and the call behind every projected `<gate>.<op>` tool
// (`observe_operation`; the placeholder itself is a constant there, not a quoted name). A tool the
// Handle cannot call would only ever answer 403; a ceiling capability with no tool is either
// unreachable or a widening nobody wired up — both fail here.
//
// S11 AA5a-1: one more kind of ceiling capability has no tool on purpose — what the ceiling holds
// only so a Worker the admin agent starts keeps it (handles.ts `ADMIN_AGENT_CEILING_FOR_ITS_WORKERS`:
// a child Handle keeps only what its parent holds). `report_task_result` is one, and
// `report_tool_calls` (legacy 155) the other: their handlers refuse any session but a WorkerRun's,
// so the admin agent's own call could only answer 403. Named
// here as well as in the kernel, so adding to either alone fails this guard; registering one as a
// tool fails it too.
// -------------------------------------------------------------------------------------------

export const ADMIN_CEILING_REACHED_BY_PROJECTION = new Set([
  'list_allowed_operations',
  'observe_operation',
]);

export const ADMIN_CEILING_FOR_ITS_WORKERS = new Set(['report_task_result', 'report_tool_calls']);

export function checkAdminToolsWithinCeiling(adminToolNames, ceilingNames) {
  const violations = [];
  const ceiling = new Set(ceilingNames);
  const tools = new Set(adminToolNames);
  for (const name of tools) {
    if (ceiling.has(name)) continue;
    violations.push(
      `packages/platform-extension/src/modes/admin.ts: admin mode registers "${name}", which is not on the admin agent ceiling (ADMIN_AGENT_CEILING_CAPABILITY_NAMES) — its Handle cannot call it`,
    );
  }
  for (const name of ceiling) {
    if (
      tools.has(name) ||
      ADMIN_CEILING_REACHED_BY_PROJECTION.has(name) ||
      ADMIN_CEILING_FOR_ITS_WORKERS.has(name)
    ) {
      continue;
    }
    violations.push(
      `packages/kernel/src/governance/capability/handles.ts: "${name}" is on the admin agent ceiling but admin mode registers no tool for it — add it to ADMIN_TOOL_CAPABILITY_NAMES, or take it off the ceiling`,
    );
  }
  for (const name of ADMIN_CEILING_REACHED_BY_PROJECTION) {
    if (tools.has(name)) {
      violations.push(
        `packages/platform-extension/src/modes/admin.ts: "${name}" is reached through the gate projection, never registered as a tool of its own`,
      );
    }
    if (!ceiling.has(name)) {
      violations.push(
        `packages/kernel/src/governance/capability/handles.ts: the gate projection needs "${name}" on the admin agent ceiling`,
      );
    }
  }
  for (const name of ADMIN_CEILING_FOR_ITS_WORKERS) {
    if (tools.has(name)) {
      violations.push(
        `packages/platform-extension/src/modes/admin.ts: "${name}" is on the ceiling only for a Worker the admin agent starts, never registered as a tool of its own`,
      );
    }
    if (!ceiling.has(name)) {
      violations.push(
        `packages/kernel/src/governance/capability/handles.ts: a Worker the admin agent starts needs "${name}" on the admin agent ceiling`,
      );
    }
  }
  return violations;
}

// -------------------------------------------------------------------------------------------
// One file's check — pure, given its already-loaded tool set and allow-list (unit-testable
// without touching the filesystem).
// -------------------------------------------------------------------------------------------

/** What a violation in a platform prompt tells its author to do. */
export function promptFileFix(candidate) {
  return `fix the prompt, or if this is intentional, add "${candidate}" to ALLOWED_NON_TOOL_WORDS in scripts/guards/prompt-contract.mjs with a one-line reason`;
}

/** What a violation in a pack's Worker prompt or Skill tells its author to do: a pack file is not
 *  read with a key of its own in ALLOWED_NON_TOOL_WORDS (its path carries a version), and widening
 *  the `ontology/ops-runner.yaml` set it shares would widen that prompt too. */
export function packFileFix(candidate) {
  return `fix the Worker prompt or Skill (a pack's Worker runs in worker mode, with its gate tools and report_result only), or, when "${candidate}" is an Operation or a param of a connector the pack uses, list that connector under requires.connectors in the pack's pack.yaml — not ALLOWED_NON_TOOL_WORDS, which pack files share with ontology/ops-runner.yaml`;
}

export function checkPromptFile(
  relativePath,
  systemPrompt,
  toolSet,
  extraAllowed,
  fixFor = promptFileFix,
) {
  const violations = [];
  for (const candidate of extractCandidateIdentifiers(systemPrompt)) {
    if (toolSet.has(candidate) || extraAllowed.has(candidate)) continue;
    violations.push(
      `${relativePath}: backtick identifier "${candidate}" is neither a tool this mode registers nor an allow-listed word — ${fixFor(candidate)}`,
    );
  }
  return violations;
}

// -------------------------------------------------------------------------------------------
// Legacy 969: a pack's Worker prompts and Skills are read by a Worker as instructions, and a
// pack's Workers run in worker mode — yet ops-base v3's Skill told them to call `search`,
// `list_facts` and `observe_operation`, and knowledge v1's `list_allowed_operations`, none of which
// worker mode registers. The newest version of every pack is checked like
// `ontology/ops-runner.yaml`: worker tools, result-contract keys and the words worker mode itself
// prints, plus the Operation and parameter names of the connector presets the pack requires (a
// Skill tells its Worker which Operation to call with what). An earlier version is published and
// immutable, so it is not checked.
// -------------------------------------------------------------------------------------------

/** The newest version directory of each pack under `packsDir` (`<name>/<version>/`, a version
 *  being a positive integer), in name order: `[{ name, version, dir }]` with `dir` relative to
 *  the repository root. */
export function latestPackVersionDirs(packsDir = 'packs') {
  const absolute = path.join(REPO_ROOT, packsDir);
  if (!existsSync(absolute)) return [];
  const latest = [];
  for (const pack of readdirSync(absolute, { withFileTypes: true })) {
    if (!pack.isDirectory()) continue;
    const versions = readdirSync(path.join(absolute, pack.name), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[1-9][0-9]*$/.test(entry.name))
      .map((entry) => Number(entry.name));
    if (versions.length === 0) continue;
    const version = Math.max(...versions);
    latest.push({ name: pack.name, version, dir: `${packsDir}/${pack.name}/${version}` });
  }
  return latest.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The words a connector preset's Operations let a Skill name: each Operation's name and the
 *  names of its parameters (a dotted name such as `kb.list` is no candidate identifier anyway). */
export function connectorPresetWords(operations) {
  const words = new Set();
  for (const operation of Array.isArray(operations) ? operations : []) {
    if (typeof operation?.name === 'string') words.add(operation.name);
    const properties = operation?.params_schema?.properties;
    if (properties && typeof properties === 'object') {
      for (const name of Object.keys(properties)) words.add(name);
    }
  }
  return words;
}

/** The text to check in each file of a pack version: every Worker's `systemPrompt` and every
 *  Skill's whole Markdown, with the words that version's connector presets add. */
function loadPackPromptFiles() {
  const files = [];
  for (const { dir } of latestPackVersionDirs()) {
    const manifest = parseYaml(readRepoFile(`${dir}/pack.yaml`)) ?? {};
    const connectors = Array.isArray(manifest.requires?.connectors)
      ? manifest.requires.connectors
      : [];
    const presetWords = new Set();
    for (const connector of connectors) {
      const operationsPath = `connectors/${connector}/operations.json`;
      if (!existsSync(path.join(REPO_ROOT, operationsPath))) continue;
      for (const word of connectorPresetWords(JSON.parse(readRepoFile(operationsPath)))) {
        presetWords.add(word);
      }
    }
    for (const [subdir, extension] of [
      ['workers', '.yaml'],
      ['skills', '.md'],
    ]) {
      const absolute = path.join(REPO_ROOT, dir, subdir);
      if (!existsSync(absolute)) continue;
      for (const name of readdirSync(absolute).sort()) {
        if (!name.endsWith(extension)) continue;
        const relativePath = `${dir}/${subdir}/${name}`;
        const raw = readRepoFile(relativePath);
        const text = extension === '.yaml' ? parseYaml(raw)?.systemPrompt : raw;
        files.push({ path: relativePath, text, presetWords });
      }
    }
  }
  return files;
}

// -------------------------------------------------------------------------------------------

const PROMPT_FILES = [
  { path: 'ontology/entry-agent.yaml', toolSetKey: 'entryTools', includeResultContractKeys: false },
  { path: 'ontology/ops-runner.yaml', toolSetKey: 'workerTools', includeResultContractKeys: true },
  // S11 AA4c-2: the admin agent's system prompt (only a prompt — no WorkerDefinition holds it).
  { path: 'ontology/admin-agent.yaml', toolSetKey: 'adminTools', includeResultContractKeys: false },
  // S11 GO18 (#481 on #1102): the kernel's own Workers run in worker mode too — the goal planner
  // and the goal reviewer name its tools, never a result-contract field they may not write.
  {
    path: 'ontology/goal-planner.yaml',
    toolSetKey: 'workerTools',
    includeResultContractKeys: false,
  },
  {
    path: 'ontology/goal-reviewer.yaml',
    toolSetKey: 'workerTools',
    includeResultContractKeys: false,
  },
];

export async function main() {
  const {
    entryTools,
    workerTools,
    adminTools,
    adminCapabilityNames,
    adminCeilingNames,
    resultContractKeys,
    proposeGoal,
    proposeTrigger,
    goalUpdateWords,
    goalChangeWords,
    precedentPolarityWords,
  } = await loadModeToolSets();
  const toolSetsByKey = { entryTools, workerTools, adminTools };
  const violations = [...checkAdminToolsWithinCeiling(adminCapabilityNames, adminCeilingNames)];

  for (const file of PROMPT_FILES) {
    const raw = readRepoFile(file.path);
    const parsed = parseYaml(raw);
    const systemPrompt = parsed?.systemPrompt;
    if (typeof systemPrompt !== 'string') {
      violations.push(`${file.path}: no "systemPrompt" string field found`);
      continue;
    }
    const baseToolSet = toolSetsByKey[file.toolSetKey];
    const toolSet = file.includeResultContractKeys
      ? new Set([...baseToolSet, ...resultContractKeys])
      : baseToolSet;
    const isEntry = file.path === 'ontology/entry-agent.yaml';
    const allowed = new Set([
      ...(ALLOWED_NON_TOOL_WORDS[file.path] ?? []),
      // S11 GO5e: checked against propose_goal itself just below, not allowed blind; GO5e-2's
      // milestone fields against the system.goal_update content, and its changes are the
      // registry's own GoalRunChange values.
      ...(isEntry
        ? [
            ...PROPOSE_GOAL_SCHEMA_WORDS,
            ...PROPOSE_GOAL_REFUSAL_CODES,
            ...GOAL_UPDATE_FIELD_WORDS,
            ...goalChangeWords,
            // S11 GO17: the registry's own polarity values, each required just below.
            ...precedentPolarityWords,
            // C-006 TR3c: checked against propose_trigger just below.
            ...PROPOSE_TRIGGER_SCHEMA_WORDS,
            ...PROPOSE_TRIGGER_REFUSAL_CODES,
          ]
        : []),
    ]);
    violations.push(...checkPromptFile(file.path, systemPrompt, toolSet, allowed));

    // S8 W2-K1 (leftover 72): the entry-prompt content rules — entry-agent.yaml only, the one
    // file these rules are about (ops-runner.yaml has no "every find_* empty"/"reply language"
    // concept of its own).
    if (isEntry) {
      violations.push(
        ...checkProposeGoalWords(file.path, proposeGoal.schemaWords, proposeGoal.description),
        ...checkProposeTriggerWords(
          file.path,
          proposeTrigger.schemaWords,
          proposeTrigger.description,
        ),
        ...checkGoalUpdateWords(file.path, goalUpdateWords),
        ...checkGoalChangeWords(file.path, systemPrompt, goalChangeWords),
        ...checkPrecedentPolarityWords(file.path, systemPrompt, precedentPolarityWords),
        ...checkProposeGoalDescription(
          'packages/shared/src/capabilities.ts (propose_goal description)',
          proposeGoal.description,
        ),
      );
      for (const check of ENTRY_PROMPT_CONTENT_CHECKS) {
        violations.push(...check(file.path, systemPrompt));
      }
    }
  }

  // Legacy 969: the newest version of every pack, in worker mode (section above).
  const workerToolsAndContract = new Set([...workerTools, ...resultContractKeys]);
  for (const file of loadPackPromptFiles()) {
    if (typeof file.text !== 'string') {
      violations.push(`${file.path}: no "systemPrompt" string field found`);
      continue;
    }
    const allowed = new Set([
      ...ALLOWED_NON_TOOL_WORDS['ontology/ops-runner.yaml'],
      ...file.presetWords,
    ]);
    violations.push(
      ...checkPromptFile(file.path, file.text, workerToolsAndContract, allowed, packFileFix),
    );
  }

  if (violations.length > 0) {
    console.error(`prompt-contract: ${violations.length} violation(s) found:\n`);
    for (const violation of violations) {
      console.error(`  ${violation}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log('prompt-contract: no violations found.');
}

// Run only when executed directly (`node scripts/guards/prompt-contract.mjs`), never on import —
// same convention `vocabulary.mjs` uses, so the unit test can import the pure functions without a
// full repo scan + process.exitCode side effect as an import-time surprise.
const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  await main();
}

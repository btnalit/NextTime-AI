import { z } from 'zod';
import type { WorkerDefinitionKind } from './enums.js';
import {
  hostPatternProblem,
  isIpLiteralPattern,
  normalizeDenyHostPattern,
  normalizeHostname,
} from './net-address.js';
import { StepOutputSchemaSchema } from './output-schema.js';

/**
 * worker-definition: the Zod shape of `worker_definitions.definition` (design doc §5.1.4
 * WorkerDefinition row, §9.2 `definition jsonb` — "模型白名单、prompt、skills、扩展、所需
 * capability、能力上限"; docs/development-tasks.md S2.6). `kind` (entry/worker) is **not** a field
 * of this schema — it is already the sibling `worker_definitions.kind` DB column
 * (migrations/worker/0001_worker_definitions.sql) and the `propose_worker_definition`
 * capability's own top-level `kind` param (packages/shared/src/capabilities.ts) — so the content
 * shape to validate against is chosen by `workerDefinitionContentSchemaFor(kind)`, never
 * re-derived from inside the jsonb itself (one source of truth for `kind`, not two that could
 * disagree).
 *
 * Deliberately minimal for S2.6's scope: `capabilities`/`egressDeny` (entry) and `skills` (worker)
 * are the fields S2.6's own deliverables actually consume (the entry ceiling check, entry-agent's
 * egress deny list, and S2.14's "WorkerDefinition `uses` Skill" respectively) — richer fields
 * (`gates`/`can_act_on` targets, per-Operation allowlists) are S2.4/S2.7/S2.13/S2.14 territory and
 * are not speculatively added here (B2 "write only what was asked for").
 *
 * S2.7 addition: `name`/`description` (both kinds — `find_workers`'s ranking, `substrate/graph/
 * find-means.ts`, needs *some* human-readable text to match a `need` query against; the graph
 * projection of a WorkerDefinition Object otherwise carries only `{kind}`,
 * `substrate/ontology/meta-objects.ts`) and, for `kind='worker'`, `capabilities`/`gates` — the
 * WorkerDefinition's own declared needs `application/task/invoke.ts`'s child-Handle minting
 * requires (design doc §5.1.4 "WorkerDefinition --requires--> Capability",
 * "WorkerDefinition --can_act_on--> Gatekeeper"). `capabilities`/`gates` are both optional and
 * default to the platform's fixed worker ceiling / no gates respectively when omitted — see
 * `governance/capability/handles.ts`'s `WORKER_CEILING_CAPABILITIES` and
 * `application/task/invoke.ts`'s `computeChildHandleScope` for exactly how they are consumed.
 *
 * feat/egress-definition-lists addition: `egressDeny` is no longer entry-only — both kind-specific
 * schemas below now carry it (design doc §7.9 names both "WorkerRun" and "入口会话" as targets of a
 * WorkerDefinition's own allow/deny list). Still deny-list only, both kinds: `egressAllow` is not
 * part of the domain today — neither schema below defines it, and nothing in this change invents
 * it.
 */

/** `<provider>/<id>` — never a hard-coded default (this file, like every other, names no real
 *  provider or model id): a workspace sets this via `create-workspace --entry-model` or a later
 *  `propose_worker_definition` call, never a value baked into checked-in YAML. */
export const WorkerDefinitionModelSchema = z.string().min(1);

const WorkerDefinitionContentBaseSchema = z.object({
  /** The system prompt pi is launched with (§7.2 "--system-prompt 来自该用户入口 WorkerDefinition
   *  的已发布版本"). Required — a WorkerDefinition with no prompt is not a usable definition. */
  systemPrompt: z.string().min(1),
  /** Left empty in the checked-in `ontology/*.yaml` templates; a workspace sets it (§7.7 "厂商与
   *  模型是配置", never a platform-wide default). */
  model: WorkerDefinitionModelSchema.optional(),
  /** S2.7: human-readable name/summary, purely for `find_workers`/`find_operations`/
   *  `find_procedures` text-match ranking (`substrate/graph/find-means.ts`) — never interpreted by
   *  the kernel otherwise. Optional; a definition with neither is still valid, just less
   *  discoverable by a text `need` query (it remains discoverable by `list_worker_definitions` and
   *  by direct `definitionId`). */
  name: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
});

/**
 * `egressDeny` (both kinds): host names, each matched case-insensitively as a suffix — the name
 * itself and every subdomain (`internal.example` denies `internal.example` and
 * `git.internal.example`). A leading `.` or `*.` is accepted and parses to the bare name
 * (`normalizeDenyHostPattern`; it can only deny more). Refused, with the reason: anything the
 * egress proxy could never match — a wildcard elsewhere, a scheme / port / path / CIDR, spaces,
 * a non-ASCII name — and IP literals. IPs are not part of this list: the egress proxy already
 * denies every private range by address (`packages/egress-proxy/src/policy.ts`), and a name entry
 * cannot express "this public address" (a request can spell an IP several ways, and a name that
 * resolves to it is not covered). Checked on the list, not per element, so a refusal's issue path
 * is the field itself (`egressDeny`) — what a form maps its errors by.
 *
 * fix/egress-suffix-match: this comment used to promise "a hostname or a `.suffix` entry" while
 * the matcher (`matchesSuffix`) never matched a leading `.`, so every such entry was a silent
 * no-op. The egress proxy now canonicalizes deny entries the same way (`matchesDenySuffix`), so
 * entries already published in either spelling take effect without being re-published.
 */
export const EgressDenyListSchema = z.array(z.string().min(1)).transform((entries, ctx) =>
  entries.map((raw) => {
    const entry = normalizeDenyHostPattern(raw);
    const problem = isIpLiteralPattern(entry)
      ? 'is an IP address — egressDeny holds host names only (the egress proxy already denies private ranges by address)'
      : hostPatternProblem(entry);
    if (problem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `egressDeny entry "${raw}" ${problem}`,
      });
    }
    // `hostPatternProblem` judges the name with one more trailing root dot dropped, so return that
    // form: `x..` is stored as `x`, never as the non-canonical `x.`.
    return normalizeHostname(entry);
  }),
);

/** `kind='entry'` content (design doc §5.1.4 "entry 类的能力上限"). `capabilities` must be a subset
 *  of `governance/capability/handles.ts`'s `entryScope()` ceiling — checked by the kernel service
 *  (`application/worker/definitions.ts`), not by this pure schema, since the ceiling is runtime
 *  data derived from the capability registry, not something a Zod shape alone can express. */
export const EntryWorkerDefinitionContentSchema = WorkerDefinitionContentBaseSchema.extend({
  capabilities: z.array(z.string().min(1)),
  /** Egress deny-list seeded empty in the checked-in template (§7.9 "按 WorkerDefinition 的允许/
   *  拒绝清单过滤"); platform-specific, so never pre-populated with real hostnames here. Entry
   *  semantics: `EgressDenyListSchema` above (a host name matching itself and every subdomain;
   *  no IPs/CIDRs). Same field, same semantics, on `WorkerWorkerDefinitionContentSchema` below
   *  (feat/egress-definition-lists). */
  egressDeny: EgressDenyListSchema.optional(),
}).strict();
export type EntryWorkerDefinitionContent = z.infer<typeof EntryWorkerDefinitionContentSchema>;

/**
 * Legacy 642 (external review 2026-12-05, X2): the capabilities a Worker starts Workers of its own
 * with — finding one it may delegate to and starting it. A WorkerDefinition that does not declare
 * `capabilities` never gets them (the kernel's `defaultWorkerCapabilities`), and a goal step's
 * Handle never holds them whatever its definition declares (legacy 981: the advancer starts every
 * step's Worker itself). Worker mode registers no tool for either, but any process in a Worker's
 * container can call the kernel with the run's Handle: a Worker that reads logs or documents and
 * held `invoke_worker` could start any published Worker on its own gates, `request_action`
 * included (`delegatedRequestAction`), with an input of its choosing. A definition that nests
 * declares them itself — and the console's ops-runner template, whose Worker does not, leaves them
 * out too.
 */
export const WORKER_DERIVATION_CAPABILITY_NAMES: ReadonlySet<string> = new Set([
  'invoke_worker',
  'find_workers',
]);

/** Legacy 967 stage 4: the most tokens a WorkerDefinition or a goal step's WorkerSpec may declare
 *  for one Task. What a Task starts with is also held to the workspace's `task.max_token_budget`
 *  (`application/task/quotas.ts`), which a workspace owner sets well below this. */
export const MAX_DECLARED_TOKEN_BUDGET = 10_000_000;

/**
 * `kind='worker'` content. `skills` names published Skills this definition `uses` (§5.1.4 "Skill
 * ... WorkerDefinition uses Skill，容器启动时装载", S2.14) — referenced by name/id only; resolving
 * and mounting them is S2.14's job.
 *
 * `capabilities`/`gates` (S2.7): the WorkerDefinition's own declared needs — what
 * `application/task/invoke.ts`'s `invokeWorker` must be able to prove the calling Handle already
 * holds before minting a child Handle for a WorkerRun of this definition (never granted "for
 * free" — see `governance/capability/handles.ts`'s module doc comment on `WORKER_CEILING_
 * CAPABILITIES` for the exact rule, including why an execute-class capability here can never be
 * silently dropped). `capabilities` omitted defaults to the full worker ceiling *minus* every
 * execute-class capability and {@link WORKER_DERIVATION_CAPABILITY_NAMES} (least-privilege: a
 * definition that never says it needs to act on a system gets an observe/propose-only Handle, and
 * one that never says it starts Workers of its own starts none); `gates` (Gatekeeper Object ids
 * this definition `can_act_on`) omitted defaults to no gates at all. Legacy 1186: a list without
 * `assert_fact` also says the Worker writes no Facts — the kernel refuses each one its report
 * asserts (`application/task/fact-declaration.ts`); omitted, it writes them.
 *
 * `egressDeny` (feat/egress-definition-lists): same shape and semantics as the entry schema's own
 * field below — design doc §7.9 "按来源容器解析到 WorkerRun / 入口会话，套用其 WorkerDefinition 的允许 /
 * 拒绝清单" names *both* WorkerRun and entry session as targets of a WorkerDefinition's own egress
 * list, not entry alone. Added here (S2.6 originally scoped this field to `kind='entry'` only —
 * see this schema's own "rejects an entry-only field" test history) once a real consumer existed:
 * `application/task/spawn.ts` forwards a `kind='worker'` WorkerDefinition's own `egressDeny` into
 * the spawned WorkerRun container's source-map registration, narrowing that Task's own egress on
 * top of (never in place of) the platform's fixed deny list — never a widening. Optional; a
 * WorkerDefinition with none behaves exactly as before this field existed.
 */
export const WorkerWorkerDefinitionContentSchema = WorkerDefinitionContentBaseSchema.extend({
  skills: z.array(z.string().min(1)).optional(),
  capabilities: z.array(z.string().min(1)).optional(),
  gates: z.array(z.string().min(1)).optional(),
  egressDeny: EgressDenyListSchema.optional(),
  /**
   * S11 GO13 (plan §4.12): the Worker's contract — what input it expects and what structured
   * output it reports, in the JSON Schema subset a step's `outputSchema` uses (`output-schema.ts`,
   * root `type: 'object'`, the same bounds and validator). A declaration the author makes so a
   * planner can choose a Worker and wire steps to it, frozen with the version like the rest of
   * its content; never authority (the ChangePlan classifier: not widening) and never in force by
   * itself. A plan holds a step to an output contract only by writing it in the step's own
   * `outputSchema` (the requester confirms what is in force — GO13 fork F1 = A): a plan's check
   * hints when a step leaves out the Worker's (`step_output_contract_unused`), and when a step's
   * static input does not match `inputSchema` (`step_input_mismatch`, F2 = A). `invoke_worker`
   * does not check either. Optional; a definition with neither declares no contract.
   */
  inputSchema: StepOutputSchemaSchema.optional(),
  outputSchema: StepOutputSchemaSchema.optional(),
  /**
   * Legacy 967 stage 4 (docs/tool-result-and-budget-design-2026-11-27.md §4.5): the tokens one
   * Task of this Worker starts with — a delegation, each segment that continues it, a goal step's
   * attempt — in place of the workspace's `task.default_token_budget`, never more than its
   * `task.max_token_budget`, and in a goal never more than what is left of the goal's. A step's
   * WorkerSpec `tokenBudget` is the same, set for that step in place of this one. Counted as a
   * budget is (a cache re-read at a tenth, stage 2). Declared by whoever publishes the version —
   * a person; an agent only proposes it. Optional: left out, the workspace default.
   */
  tokenBudget: z.number().int().positive().max(MAX_DECLARED_TOKEN_BUDGET).optional(),
}).strict();
export type WorkerWorkerDefinitionContent = z.infer<typeof WorkerWorkerDefinitionContentSchema>;

export type WorkerDefinitionContent = EntryWorkerDefinitionContent | WorkerWorkerDefinitionContent;

/** Picks the kind-specific content schema (see this module's doc comment for why `kind` itself is
 *  never a field inside the schema being picked). */
export function workerDefinitionContentSchemaFor(
  kind: WorkerDefinitionKind,
): typeof EntryWorkerDefinitionContentSchema | typeof WorkerWorkerDefinitionContentSchema {
  return kind === 'entry'
    ? EntryWorkerDefinitionContentSchema
    : WorkerWorkerDefinitionContentSchema;
}

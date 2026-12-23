import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DraftOrigin, PLATFORM_META_ONTOLOGY_FAMILY } from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { assertOntologyFamilyName, loadOntologyFamilyId, nameOntologyFamily } from './families.js';
import { assertOntologyPublishable, lockOntologyNamespace } from './namespace.js';
import { OntologyDefinitionParseError, parseOntologyDefinition } from './schema.js';
import type { OntologyDefinition } from './schema.js';

/**
 * substrate/ontology/loader: parses and publishes a `ontology/*.yaml` file as an `ontology_versions`
 * row (design doc §5.1.2 OntologyVersion/ObjectType/LinkType, §7.10 "机制与内容分离...`ontology/
 * <domain>/`...走 git 与 PR，经 human 通道发布进图"; docs/development-tasks.md S2.6, S3.1).
 *
 * S2.6 shipped the bootstrap-only path (`publishOntologyVersion`/`seedPlatformMetaOntology`): a
 * single, fixed file (`platform-meta.yaml`) published once per workspace at `create-workspace`
 * time, always starting a fresh `id`. S3.1 (this task) generalizes that into a reusable domain-
 * pack loader (`publishOntologyDomainPack`, `deriveOntologyPackId`) any number of named packs can
 * call, republishing under the *same* `id` family each time — see those functions' own doc
 * comments. The Zod parsing itself (`OntologyDefinitionSchema` et al.) moved to `./schema.ts` (and,
 * beneath that, `@nexttime/shared`'s `ontology-definition.ts`) as part of the same task — re-
 * exported below for every import site that used to reach it through this file.
 *
 * Seeding happens at **bootstrap/publish time** (not inside a SQL migration): `ontology_versions`
 * rows are workspace-scoped (I1: every row carries `workspace_id`, RLS-gated), while migrations
 * run once per *database*, before any workspace exists. `create-workspace` seeds
 * `platform-meta.yaml` directly (no separate draft phase — a bootstrap seed has no other reviewer
 * than the same owner who is creating the workspace), mirroring how `worker/definitions.ts`'s
 * `create-workspace` seeding publishes the entry WorkerDefinition's v1 in the same call. What a
 * later release adds to that file reaches the workspaces that already exist when the kernel starts
 * (`syncPlatformMetaOntology`, legacy 530).
 * `publishOntologyDomainPack` is not wired into `create-workspace` by this task (`cli/bootstrap.ts`
 * is not in this task's owned files) — it is the seam a bootstrap follow-up or an operator-run CLI
 * calls to publish `ontology/ops-assets-v1.yaml` (or a future domain pack) into a given workspace.
 */

export {
  OntologyDefinitionParseError,
  OntologyDefinitionSchema,
  parseOntologyDefinition,
} from './schema.js';
export type {
  ActionTypeDefinition,
  LinkTypeDefinition,
  ObjectTypeDefinition,
  OntologyDefinition,
} from './schema.js';

/** Reads and parses one `ontology/*.yaml` file from disk. */
export async function loadOntologyDefinitionFile(filePath: string): Promise<OntologyDefinition> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new OntologyDefinitionParseError(filePath, err);
  }
  return parseOntologyDefinition(text, filePath);
}

// -------------------------------------------------------------------------------------------
// ontology/ directory resolution — mirrors cli/migrate.ts's `defaultMigrationsDir()` (see that
// file's own doc comment: the same "here, two levels up" computation resolves correctly for both
// the .ts source (packages/kernel/src/substrate/ontology/loader.ts) and the compiled dist output
// (packages/kernel/dist/substrate/ontology/loader.js) in local dev, since both sit at the same
// depth under packages/kernel/{src,dist}/. Unlike migrations/ (co-located inside packages/kernel/
// and therefore already carried into the deployed image by `pnpm deploy`), ontology/ is
// **repo-root** content (design doc §10.1) — the deployed kernel image has no repo root at all
// (`pnpm deploy --prod --legacy` flattens the package to /app), so the kernel package's own
// container build file explicitly copies ontology/ to /app/ontology in its runtime stage and sets
// `ONTOLOGY_DIR=/app/ontology` — this function's own relative-path fallback below only ever
// executes in local dev.
// -------------------------------------------------------------------------------------------

function defaultOntologyDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // here = packages/kernel/{src,dist}/substrate/ontology. Five levels up reaches repo root:
  // ontology -> substrate -> {src,dist} -> kernel -> packages -> repo root.
  return path.join(here, '..', '..', '..', '..', '..', 'ontology');
}

/** Resolves the `ontology/` directory: `ONTOLOGY_DIR` env var when set (always set in the
 *  container — see this module's own doc comment), else the repo-root-relative dev default. */
export function resolveOntologyDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ONTOLOGY_DIR || defaultOntologyDir();
}

// -------------------------------------------------------------------------------------------
// publishOntologyVersion — bootstrap-time seeding (no draft phase, see this module's doc comment)
// -------------------------------------------------------------------------------------------

export interface OntologyVersionDbRow {
  workspace_id: string;
  id: string;
  version: number;
  status: string;
  definition: OntologyDefinition;
  proposed_by: string;
  origin: DraftOrigin | null;
  published_by: string | null;
  created_at: Date;
  published_at: Date | null;
}

export interface OntologyVersionRow {
  readonly workspaceId: string;
  readonly id: string;
  readonly version: number;
  readonly status: string;
  readonly definition: OntologyDefinition;
  readonly proposedBy: string;
  /** S11 AA3a (legacy 293): who wrote this version — `null` for one written before it was
   *  recorded (core/0051). */
  readonly origin: DraftOrigin | null;
  readonly publishedBy: string | null;
  readonly createdAt: Date;
  readonly publishedAt: Date | null;
}

/** Exported so `registry.ts` maps the identical `ontology_versions` row shape the same way,
 *  rather than redefining an equivalent function against a second copy of `OntologyVersionDbRow`. */
/** The columns every `OntologyVersionDbRow` read selects. */
export const ONTOLOGY_VERSION_COLUMNS = `workspace_id, id, version, status, definition, proposed_by,
  origin, published_by, created_at, published_at`;

export function mapOntologyVersionRow(row: OntologyVersionDbRow): OntologyVersionRow {
  return {
    workspaceId: row.workspace_id,
    id: row.id,
    version: row.version,
    status: row.status,
    definition: row.definition,
    proposedBy: row.proposed_by,
    origin: row.origin ?? null,
    publishedBy: row.published_by,
    createdAt: row.created_at,
    publishedAt: row.published_at,
  };
}

export interface PublishOntologyVersionInput {
  /** Stable ontology identifier (`ontology_versions.id`). Omit to start a new one (a fresh
   *  `gen_random_uuid()`, version 1); given, publishes the next version under that existing id —
   *  `create-workspace` always omits it (each workspace's platform-meta ontology is its own
   *  fresh id, version 1), but re-running the loader against an existing workspace to publish an
   *  updated platform-meta.yaml is the same call with the prior id supplied. */
  readonly id?: string;
  readonly definition: OntologyDefinition;
  /** Both `proposed_by` and `published_by` — see this module's doc comment on why a bootstrap
   *  seed has no separate draft/review step. */
  readonly principalId: string;
  /** S11 AA3a (legacy 293): who wrote the definition (`DRAFT_ORIGIN_VALUES`). */
  readonly origin: DraftOrigin;
  /** Legacy 706: the family's name, recorded with this publish (`families.ts`,
   *  `ontology_families`) when the family has none yet — never renamed (F1). Omit for a family
   *  that has no name (a console draft's). */
  readonly family?: string;
}

/** R-60: serializes every publish into one ontology family (`registry.ts`'s `publishOntologyDraft`
 *  and this file's `publishOntologyVersion`) until the transaction ends, so the "has the family's
 *  published head moved since this draft was proposed" check and the publish itself are one step —
 *  two drafts made from the same base can no longer both pass the check concurrently. Same
 *  `pg_advisory_xact_lock(hashtext(...))` convention `application/platform/modules.ts` uses, keyed
 *  on a namespaced string. I-P1: takes the workspace's namespace lock first (`namespace.ts`), so
 *  every publisher acquires the two in the same order. */
export async function lockOntologyFamily(
  client: PoolClient,
  workspaceId: string,
  id: string,
): Promise<void> {
  await lockOntologyNamespace(client, workspaceId);
  await client.query('select pg_advisory_xact_lock(hashtext($1::text))', [
    `ontology_family:${workspaceId}:${id}`,
  ]);
}

/** Publishes `input.definition` as a `published` `ontology_versions` row for `workspaceId`
 *  (bootstrap-time seeding — see this module's doc comment). I-P1: refuses with
 *  `OntologyNamespaceConflictError` (nothing written) when an ObjectType / ActionType name is
 *  already another family's, and with `OntologyLinkEndpointError` when a LinkType end would name
 *  an ObjectType no published family declares (legacy 303). */
export async function publishOntologyVersion(
  client: PoolClient,
  workspaceId: string,
  input: PublishOntologyVersionInput,
): Promise<OntologyVersionRow> {
  if (input.id) await lockOntologyFamily(client, workspaceId, input.id);
  else await lockOntologyNamespace(client, workspaceId);
  await assertOntologyPublishable(client, workspaceId, input.id ?? null, input.definition);
  const nextVersion = await nextOntologyVersion(client, workspaceId, input.id);
  const result = await client.query<OntologyVersionDbRow>(
    `insert into ontology_versions
       (workspace_id, id, version, status, definition, proposed_by, origin, published_by,
        published_at)
     values
       ($1, coalesce($2::uuid, gen_random_uuid()), $3, 'published', $4::jsonb, $5, $6, $5, now())
     returning ${ONTOLOGY_VERSION_COLUMNS}`,
    [
      workspaceId,
      input.id ?? null,
      nextVersion,
      JSON.stringify(input.definition),
      input.principalId,
      input.origin,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('publishOntologyVersion: INSERT ... RETURNING produced no row');
  if (input.family !== undefined) {
    await nameOntologyFamily(client, workspaceId, row.id, input.family);
  }
  return mapOntologyVersionRow(row);
}

/** The latest **published** `ontology_versions` row of the family `id` in `workspaceId`, or `null`
 *  when the family was never published there — what a Worker or collector writes against right
 *  now. Published-only: a draft under the same id is someone's unpublished proposal, not the
 *  installed content (`application/platform/modules.ts` "installed", `application/change-plan`'s
 *  `before`). Read under `lockOntologyFamily` when what follows depends on it staying the head. */
export async function loadPublishedOntologyHead(
  client: PoolClient,
  workspaceId: string,
  id: string,
): Promise<OntologyVersionRow | null> {
  const result = await client.query<OntologyVersionDbRow>(
    `select ${ONTOLOGY_VERSION_COLUMNS}
       from ontology_versions
      where workspace_id = $1 and id = $2 and status = 'published'
      order by version desc
      limit 1`,
    [workspaceId, id],
  );
  const row = result.rows[0];
  return row ? mapOntologyVersionRow(row) : null;
}

/** One version of the family `id` in `workspaceId`, whatever its status, or `null` when there is
 *  no such version. */
export async function loadOntologyVersion(
  client: PoolClient,
  workspaceId: string,
  id: string,
  version: number,
): Promise<OntologyVersionRow | null> {
  const result = await client.query<OntologyVersionDbRow>(
    `select ${ONTOLOGY_VERSION_COLUMNS}
       from ontology_versions
      where workspace_id = $1 and id = $2 and version = $3`,
    [workspaceId, id, version],
  );
  const row = result.rows[0];
  return row ? mapOntologyVersionRow(row) : null;
}

/** Retires one **published** version of the family `id` (`published -> deprecated`, I12: its
 *  definition stays as it was). The family's head (`loadPublishedOntologyHead`) becomes its latest
 *  remaining published version, or none — what an ontology item's rollback relies on
 *  (`application/change-plan`, S11 P1). Returns `false`, writing nothing, when that version is not
 *  published. Caller holds `lockOntologyFamily`. */
export async function deprecatePublishedOntologyVersion(
  client: PoolClient,
  workspaceId: string,
  id: string,
  version: number,
): Promise<boolean> {
  const result = await client.query(
    `update ontology_versions
        set status = 'deprecated'
      where workspace_id = $1 and id = $2 and version = $3 and status = 'published'`,
    [workspaceId, id, version],
  );
  return result.rowCount === 1;
}

/** Exported for `registry.ts`'s `proposeOntologyChange` to reuse (S3.1) — the same "what's the
 *  next version under this id, or 1 for a fresh one" computation `publishOntologyVersion` already
 *  needed, now shared rather than re-derived a second way. */
export async function nextOntologyVersion(
  client: PoolClient,
  workspaceId: string,
  id: string | undefined,
): Promise<number> {
  if (!id) return 1;
  const result = await client.query<{ max: number | null }>(
    'select max(version) as max from ontology_versions where workspace_id = $1 and id = $2',
    [workspaceId, id],
  );
  return (result.rows[0]?.max ?? 0) + 1;
}

/** Reads this release's platform-meta ontology, `platform-meta.yaml` in `dir` (default:
 *  `resolveOntologyDir()`). */
export function loadPlatformMetaDefinition(
  dir: string = resolveOntologyDir(),
): Promise<OntologyDefinition> {
  return loadOntologyDefinitionFile(path.join(dir, 'platform-meta.yaml'));
}

/** Publishes a version of the platform-meta family — the platform's own file, written with no caller
 *  (S11 AA3a: `platform`, here and nowhere else in this module). Without an `id` it is the
 *  workspace's first, under a fresh one; legacy 706: found again by its name, which is reserved
 *  (F3). */
function publishPlatformMeta(
  client: PoolClient,
  workspaceId: string,
  input: Pick<PublishOntologyVersionInput, 'id' | 'definition' | 'principalId'>,
): Promise<OntologyVersionRow> {
  return publishOntologyVersion(client, workspaceId, {
    ...input,
    origin: 'platform',
    family: PLATFORM_META_ONTOLOGY_FAMILY,
  });
}

/** Reads the platform-meta ontology's `objectTypes`/`linkTypes` file from `dir` (default:
 *  `resolveOntologyDir()`) and publishes it for `workspaceId`/`principalId` — the one call
 *  `create-workspace` makes. */
export async function seedPlatformMetaOntology(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  dir: string = resolveOntologyDir(),
): Promise<OntologyVersionRow> {
  const definition = await loadPlatformMetaDefinition(dir);
  return publishPlatformMeta(client, workspaceId, { definition, principalId });
}

/** The names a platform-meta update added, per section; a LinkType's once per signature added. */
export interface PlatformMetaAdditions {
  readonly objectTypes: readonly string[];
  readonly linkTypes: readonly string[];
  readonly actionTypes: readonly string[];
}

/** `head` with everything `shipped` declares and `head` does not appended — an ObjectType or
 *  ActionType by name, a LinkType by name, domain and range — or `null` when nothing is missing.
 *  Nothing `head` declares is removed or reworded. */
export function withMissingDeclarations(
  head: OntologyDefinition,
  shipped: OntologyDefinition,
): { readonly definition: OntologyDefinition; readonly added: PlatformMetaAdditions } | null {
  const missingFrom = <T>(
    have: readonly T[] | undefined,
    want: readonly T[] | undefined,
    key: (entry: T) => string,
  ): T[] => {
    const present = new Set((have ?? []).map(key));
    return (want ?? []).filter((entry) => !present.has(key(entry)));
  };
  const nameOf = (entry: { readonly name: string }): string => entry.name;
  const objectTypes = missingFrom(head.objectTypes, shipped.objectTypes, nameOf);
  const linkTypes = missingFrom(head.linkTypes, shipped.linkTypes, (linkType) =>
    JSON.stringify([linkType.name, linkType.domain, linkType.range]),
  );
  const actionTypes = missingFrom(head.actionTypes, shipped.actionTypes, nameOf);
  if (objectTypes.length + linkTypes.length + actionTypes.length === 0) return null;
  return {
    definition: {
      ...head,
      objectTypes: [...head.objectTypes, ...objectTypes],
      linkTypes: [...head.linkTypes, ...linkTypes],
      ...(actionTypes.length > 0
        ? { actionTypes: [...(head.actionTypes ?? []), ...actionTypes] }
        : {}),
    },
    added: {
      objectTypes: objectTypes.map(nameOf),
      linkTypes: linkTypes.map(nameOf),
      actionTypes: actionTypes.map(nameOf),
    },
  };
}

/**
 * Legacy 530 / 304: brings `workspaceId`'s platform-meta ontology up to `shipped`, what this release
 * declares (`loadPlatformMetaDefinition`). `seedPlatformMetaOntology` runs once, at a workspace's
 * birth, so a relation a later release added — `observed`, which the kernel writes for every gate
 * observation — was never declared in an older workspace: the write guard
 * (`substrate/graph/ontology-guard.ts`) counted the kernel's own writes as violations there, and
 * would refuse them in `reject` mode.
 *
 * What is missing is published as the family's next version (`withMissingDeclarations`), so every
 * reader — the guard, I-S5-1, `list_types`, `validate` — keeps the one source it has, the published
 * versions, and none needs a rule of its own for the platform's relations. It only ever adds: a
 * kernel rolled back to a release that declares less publishes nothing, and Links already written
 * stay declared. Taking a type away, or narrowing a LinkType, is a migration's to do.
 *
 * A workspace that has published an ontology but no platform-meta one (created before S2.6) gets
 * it now; one that has published none has adopted no ontology and stays as it is (the guard's own
 * rule). `publisher` gives the Principal the version names, asked for only when there is one to
 * publish. Returns `null` when nothing was missing. The first look takes no lock; the publish looks
 * again under the namespace lock, so two kernels starting at once publish one version.
 */
export async function syncPlatformMetaOntology(
  client: PoolClient,
  workspaceId: string,
  shipped: OntologyDefinition,
  publisher: () => Promise<string>,
): Promise<{ readonly row: OntologyVersionRow; readonly added: PlatformMetaAdditions } | null> {
  const look = async () => {
    const id = await loadOntologyFamilyId(client, workspaceId, PLATFORM_META_ONTOLOGY_FAMILY);
    const head = id === null ? null : await loadPublishedOntologyHead(client, workspaceId, id);
    if (head === null) {
      const adopted = await client.query(
        `select 1 from ontology_versions where workspace_id = $1 and status = 'published' limit 1`,
        [workspaceId],
      );
      if (adopted.rows.length === 0) return null;
    }
    const next = withMissingDeclarations(
      head?.definition ?? { objectTypes: [], linkTypes: [] },
      shipped,
    );
    return next === null ? null : { id, ...next };
  };
  if ((await look()) === null) return null;
  await lockOntologyNamespace(client, workspaceId);
  const missing = await look();
  if (missing === null) return null;
  const row = await publishPlatformMeta(client, workspaceId, {
    ...(missing.id === null ? {} : { id: missing.id }),
    definition: missing.definition,
    principalId: await publisher(),
  });
  return { row, added: missing.added };
}

// -------------------------------------------------------------------------------------------
// publishOntologyDomainPack (S3.1 deliverable 1: "Loader for ontology/*.yaml domain packs →
// validated (zod) → published version; publishing identical content again yields the next version
// number"). Generalizes `seedPlatformMetaOntology` above (one fixed file, always a fresh id) into
// "any named pack, republished under its own stable id family" — a domain pack has no `name`
// column to look itself up by (`ontology_versions`' own DDL, migrations/core/0002_substrate.sql,
// only has `(workspace_id, id, version)` — `id` is an opaque uuid, not a human name), so rather
// than add one (a migration outside this task's owned files: `migrations/core/**` belongs to no
// wave-1 item this task inspected, and adding a lookup column is more machinery than this problem
// needs), `deriveOntologyPackId` derives a stable uuid *deterministically* from the pack's own
// name — same name in, same id out, every time, with no DB round trip needed to find it.
// -------------------------------------------------------------------------------------------

/**
 * Fixed, arbitrary namespace for `deriveOntologyPackId` below (RFC 4122 §4.3 UUIDv5-style
 * derivation: `SHA-1(namespace || name)`, version/variant bits forced) — chosen once and never to
 * change: changing it would silently fork every existing domain pack's version history onto a new
 * id on its very next publish (`nextOntologyVersion` would find no rows under the new id and start
 * back at version 1). Not a "real" RFC 4122 namespace registered anywhere — an internal constant,
 * fixed for this platform's own lifetime.
 */
const ONTOLOGY_PACK_NAMESPACE_HEX = '2a611b0a7b0e5b2a9b7b2e6b9f0d6a11';

/** Deterministic `ontology_versions.id` for a domain pack named `packName` — same input always
 *  produces the same uuid-shaped output, so `publishOntologyDomainPack` can find "the existing
 *  version history for this pack" without any lookup table. Exported for tests and for a future
 *  CLI/runbook step that needs to predict a pack's id ahead of publishing it. */
export function deriveOntologyPackId(packName: string): string {
  const namespaceBytes = Buffer.from(ONTOLOGY_PACK_NAMESPACE_HEX, 'hex');
  const nameBytes = Buffer.from(packName, 'utf8');
  const bytes = Buffer.from(
    createHash('sha1').update(namespaceBytes).update(nameBytes).digest().subarray(0, 16),
  );
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6); // version 5
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8); // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface PublishOntologyDomainPackInput {
  /** The pack's stable family name (e.g. `"ops-assets"`) — what `deriveOntologyPackId` hashes.
   *  Deliberately separate from `fileName` below: `ops-assets-v1.yaml` and a future
   *  `ops-assets-v2.yaml` (S3.4, "本体 v2") name the *same* family so the second publish stacks a
   *  new version onto the first pack's history rather than starting a sibling family at v1 — a
   *  caller publishing a new file revision passes the same `packName` with a different
   *  `fileName`. */
  readonly packName: string;
  /** YAML file to read, relative to `dir`. Defaults to `` `${packName}.yaml` `` (this task's own
   *  `ops-assets-v1.yaml` is published with `packName: 'ops-assets', fileName: 'ops-assets-v1.yaml'`
   *  — see that file's own header comment). */
  readonly fileName?: string;
  readonly dir?: string;
  readonly principalId: string;
}

/** Loads `<dir>/<fileName ?? packName>.yaml`, validates it, and publishes it as the next version
 *  of `packName`'s own id family (`deriveOntologyPackId`) — republishing byte-identical content
 *  still consumes the next version number (no dedup/no-op short-circuit; `publishOntologyVersion`
 *  itself never compared `definition` across versions, and this function does not add that check
 *  either), which is exactly S3.1's own acceptance criterion ("同内容再发布得 v2"). */
export async function publishOntologyDomainPack(
  client: PoolClient,
  workspaceId: string,
  input: PublishOntologyDomainPackInput,
): Promise<OntologyVersionRow> {
  // Legacy 706: the pack name is the family's name (F2), so it takes a family name's rules and is
  // never the platform-meta ontology's (F3).
  assertOntologyFamilyName(input.packName);
  const dir = input.dir ?? resolveOntologyDir();
  const fileName = input.fileName ?? `${input.packName}.yaml`;
  const definition = await loadOntologyDefinitionFile(path.join(dir, fileName));
  const id = deriveOntologyPackId(input.packName);
  return publishOntologyVersion(client, workspaceId, {
    id,
    definition,
    principalId: input.principalId,
    // S11 AA3a: an operator publishing a reviewed file from the CLI.
    origin: 'human',
    family: input.packName,
  });
}

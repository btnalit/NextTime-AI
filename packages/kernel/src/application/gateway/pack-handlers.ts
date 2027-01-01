import type {
  ExtraPacksWire,
  PackComponentStateWire,
  PackComponentWire,
  PackInstallItemWire,
  PackInstallPreviewWire,
  PackInstallResultWire,
  PackVersionWire,
  PackWire,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { type PoolLike, withWorkspace } from '../../adapters/db/pool.js';
import {
  AdminProposalSegmentUnchangedError,
  type ChangeProvenance,
  type InChangeTransaction,
  type PlannedChangeItem,
  loadFamilyProvenance,
  loadOntologyProvenance,
  markPackInstallSegmentApplied,
  openPackInstallSegment,
  verifyChangeSegment,
} from '../change-plan/index.js';
import { loadConnectorPresets } from '../gates/index.js';
import {
  type PackComponent,
  type PackComponentState,
  type PackEntry,
  type PackRegistry,
  type PackState,
  type PackVersion,
  type PlannedWorkerGates,
  type WorkerBinding,
  type WorkerGateChoice,
  installPack,
  latestPackVersion,
  loadPackRegistry,
  loadPackState,
  previewPackInstall,
  readPackDependencies,
  readPackRegistry,
  readPackRequirements,
  readWorkerBindings,
} from '../packs/index.js';
import { loadPublishedWorkerDefinitionHead } from '../worker/index.js';
import { ForbiddenError } from './authorize.js';
import type { CapabilityHandler } from './capability-handler.js';
import { toChangeProvenanceWire, toChangeVerificationWire } from './change-segment-handlers.js';
import { sourceRequirementsChecker } from './change-verification.js';

/**
 * application/gateway/pack-handlers: the thin `CapabilityHandler` layer over `application/packs`
 * (S11 P1-C) — `list_packs`, `preview_pack_install`, `install_pack` (`scope:'workspace'`, the 能力
 * 目录 能力包 tab). Each parses params, calls the domain module and projects its records to
 * `@nexttime/shared`'s `wire/packs.ts`; the reads here are each component's provenance
 * (`loadOntologyProvenance` / `loadFamilyProvenance`) and where each system the latest version
 * needs stands (`readPackRequirements`, no gate contacted) and how the workspace has each pack it
 * builds on (`readPackDependencies`, P1-F), in the same transaction as the state they explain. `install_pack` verifies the segment it recorded once it has committed (P1-E).
 */

function toPackComponentWire(component: PackComponent): PackComponentWire {
  switch (component.kind) {
    case 'ontology':
      return { kind: 'ontology', family: component.family, domainPack: component.domainPack };
    case 'skill':
      return { kind: 'skill', name: component.name, description: component.content.description };
    case 'worker':
      return {
        kind: 'worker',
        name: component.name,
        description: component.definition.description ?? null,
        systems: [...component.systems],
      };
  }
}

async function loadComponentProvenance(
  client: PoolClient,
  workspaceId: string,
  component: PackComponent,
): Promise<ChangeProvenance> {
  switch (component.kind) {
    case 'ontology':
      return loadOntologyProvenance(client, workspaceId, component.family);
    case 'skill':
      return loadFamilyProvenance(client, workspaceId, 'skill_version', component.skillId);
    case 'worker':
      return loadFamilyProvenance(
        client,
        workspaceId,
        'worker_definition_version',
        component.definitionId,
      );
  }
}

async function toComponentStateWire(
  client: PoolClient,
  workspaceId: string,
  state: PackComponentState,
  bindings: ReadonlyMap<string, WorkerBinding>,
): Promise<PackComponentStateWire> {
  const { component } = state;
  const common = {
    status: state.status,
    installedVersion: state.installedVersion,
    provenance: toChangeProvenanceWire(
      await loadComponentProvenance(client, workspaceId, component),
    ),
  };
  switch (component.kind) {
    case 'ontology':
      return {
        kind: 'ontology',
        family: component.family,
        domainPack: component.domainPack,
        ...common,
      };
    case 'skill':
      return { kind: 'skill', name: component.name, skillId: component.skillId, ...common };
    case 'worker': {
      const head = await loadPublishedWorkerDefinitionHead(
        client,
        workspaceId,
        component.definitionId,
      );
      const binding = bindings.get(component.definitionId);
      return {
        kind: 'worker',
        name: component.name,
        definitionId: component.definitionId,
        headVersion: head?.version ?? null,
        systems: [...component.systems],
        gates: (binding?.gates ?? []).map((gate) => ({ id: gate.id, name: gate.name })),
        gatesKept: binding?.kept ?? false,
        bindable: binding?.bindable ?? false,
        ...common,
      };
    }
  }
}

function toPackVersionWire(version: PackVersion): PackVersionWire {
  return {
    version: version.version,
    summary: version.summary,
    notes: version.notes,
    breaking: version.breaking,
    requiredConnectors: [...version.requiredConnectors],
    requiredPacks: version.requiredPacks.map(({ name, minVersion }) => ({ name, minVersion })),
    components: version.components.map(toPackComponentWire),
  };
}

/** S11 P1-F: the names of the connector presets this deployment ships — which required systems a
 *  platform administrator can connect from one (`PackRequirementWire.platformPreset`). */
async function connectorPresetNames(): Promise<ReadonlySet<string>> {
  return new Set((await loadConnectorPresets()).map((preset) => preset.name));
}

async function toPackWire(
  client: PoolClient,
  workspaceId: string,
  registry: PackRegistry,
  state: PackState,
  presetNames?: ReadonlySet<string>,
): Promise<PackWire> {
  const presets = presetNames ?? (await connectorPresetNames());
  const latest = latestPackVersion(state.entry);
  const bindings = await readWorkerBindings(client, workspaceId, state.entry);
  const components: PackComponentStateWire[] = [];
  for (const component of state.components) {
    components.push(await toComponentStateWire(client, workspaceId, component, bindings));
  }
  return {
    name: state.entry.name,
    source: state.entry.source,
    summary: latest.summary,
    latestVersion: latest.version,
    versions: state.entry.versions.map(toPackVersionWire),
    status: state.status,
    installedVersion: state.installedVersion,
    components,
    requirements: (
      await readPackRequirements(client, workspaceId, latest.requiredConnectors, presets)
    ).map((requirement) => ({
      connector: requirement.connector,
      state: requirement.state,
      gatekeepers: requirement.gatekeepers.map((gate) => ({ id: gate.id, name: gate.name })),
      offered: requirement.offered.map((offer) => ({
        gateId: offer.gateId,
        displayName: offer.displayName,
      })),
      ...(requirement.detached.length > 0
        ? { detached: requirement.detached.map((gate) => ({ id: gate.id, name: gate.name })) }
        : {}),
      platformPreset: requirement.platformPreset,
    })),
    dependencies: (
      await readPackDependencies(client, workspaceId, registry, latest.requiredPacks)
    ).map((dependency) => ({ ...dependency })),
  };
}

/** Item `n` installs the target's component `n` (`packSegment`): the component names what the
 *  item installs, the item what it changes; a Worker item's gates and model are `workerGates`'. */
function toInstallItemWire(
  item: PlannedChangeItem,
  target: PackVersion,
  workerGates: readonly PlannedWorkerGates[],
): PackInstallItemWire {
  const component = target.components[item.ordinal - 1];
  const common = {
    ordinal: item.ordinal,
    unchanged: item.unchanged,
    classification: item.classification,
    widening: item.widening.map((w) => ({ path: w.path, reason: w.reason })),
  };
  const { detail } = item;
  if (detail.kind === 'ontology_version' && component?.kind === 'ontology') {
    const names = (section: typeof detail.types.added) => ({
      objectTypes: [...section.objectTypes],
      linkTypes: [...section.linkTypes],
      actionTypes: [...section.actionTypes],
    });
    const before = item.before as { version: number; definitionDigest: string } | null;
    const after = item.after as { definitionDigest: string };
    return {
      ...common,
      kind: detail.kind,
      target: item.target as { family: string; ontologyId: string },
      domainPack: component.domainPack,
      before: before
        ? { version: before.version, definitionDigest: before.definitionDigest }
        : null,
      after: { definitionDigest: after.definitionDigest },
      types: {
        added: names(detail.types.added),
        removed: names(detail.types.removed),
        changed: names(detail.types.changed),
      },
    };
  }
  const before = item.before as { version: number; contentDigest: string } | null;
  const after = item.after as { contentDigest: string };
  const versions = {
    before: before ? { version: before.version, contentDigest: before.contentDigest } : null,
    after: { contentDigest: after.contentDigest },
  };
  if (detail.kind === 'skill_version' && component?.kind === 'skill') {
    return {
      ...common,
      kind: detail.kind,
      target: { skillId: component.skillId, name: component.name },
      ...versions,
      skill: {
        name: detail.content.name,
        description: detail.content.description,
        markdown: detail.content.markdown,
      },
      changedFields: [...detail.changedFields],
    };
  }
  if (detail.kind === 'worker_definition_version' && component?.kind === 'worker') {
    const { definition } = component;
    const planned = workerGates.find((worker) => worker.ordinal === item.ordinal);
    if (!planned) {
      throw new Error(`install review: Worker item ${item.ordinal} has no planned gates`);
    }
    return {
      ...common,
      kind: detail.kind,
      target: { definitionId: component.definitionId, name: component.name },
      ...versions,
      worker: {
        name: component.name,
        description: definition.description ?? null,
        systemPrompt: definition.systemPrompt,
        skills: [...(definition.skills ?? [])],
        capabilities: definition.capabilities ? [...definition.capabilities] : null,
        egressDeny: [...(definition.egressDeny ?? [])],
        tokenBudget: definition.tokenBudget ?? null,
      },
      binding: {
        systems: [...planned.systems],
        source: planned.source,
        gates: planned.gates.map((gate) => ({ id: gate.id, name: gate.name })),
        candidates: planned.candidates.map((gate) => ({
          id: gate.id,
          name: gate.name,
          connector: gate.connector,
        })),
        model: planned.model,
      },
      changedFields: [...detail.changedFields],
    };
  }
  throw new Error(
    `install review: item ${item.ordinal} (${detail.kind}) does not install component ${item.ordinal} (${component?.kind ?? 'none'})`,
  );
}

export const listPacksHandler: CapabilityHandler = async (client, workspaceId) => {
  const registry = await loadPackRegistry();
  const presets = await connectorPresetNames();
  const items: PackWire[] = [];
  for (const entry of registry.values()) {
    items.push(
      await toPackWire(
        client,
        workspaceId,
        registry,
        await loadPackState(client, workspaceId, entry),
        presets,
      ),
    );
  }
  return { result: { items } };
};

/** S11 AA5d `extra_packs_status` (platform plane): the extra packs read and those left out, read
 *  now (`readPackRegistry`). Reads no table. */
export const extraPacksStatusHandler: CapabilityHandler = async () => {
  const read = await readPackRegistry();
  const warnings = new Map(read.warnings.map((warning) => [warning.name, warning.reasons]));
  const packs = [...read.registry.values()]
    .filter((entry) => entry.source === 'extra')
    .map((entry) => {
      const latest = latestPackVersion(entry);
      return {
        name: entry.name,
        summary: latest.summary,
        latestVersion: latest.version,
        warnings: [...(warnings.get(entry.name) ?? [])],
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const result: ExtraPacksWire = {
    configured: read.extraPacksDir !== null,
    packs,
    skipped: read.skipped.map((skip) => ({ name: skip.name, reason: skip.reason })),
    unreadable: read.extraPacksUnreadable,
    checkedAt: new Date().toISOString(),
  };
  return { result };
};

/** `workerGates` as the domain takes it (by Worker name). */
function workerGateChoice(param: Record<string, string[]> | undefined): WorkerGateChoice {
  return new Map(Object.entries(param ?? {}));
}

export const previewPackInstallHandler: CapabilityHandler = async (client, workspaceId, params) => {
  const { name, workerGates } = params as {
    name: string;
    workerGates?: Record<string, string[]>;
  };
  const registry = await loadPackRegistry();
  const preview = await previewPackInstall(
    client,
    workspaceId,
    registry,
    name,
    workerGateChoice(workerGates),
  );
  const result: PackInstallPreviewWire = {
    pack: await toPackWire(client, workspaceId, registry, preview.current),
    targetVersion: preview.target.version,
    digest: preview.plan.digest,
    unchanged: preview.plan.unchanged,
    crossedVersions: preview.crossed.map((version) => version.version),
    breaking: preview.breaking,
    items: preview.plan.items.map((item) =>
      toInstallItemWire(item, preview.target, preview.workerGates),
    ),
    inUse: { ...preview.inUse },
  };
  return { result };
};

export const installPackHandler: CapabilityHandler = async (
  client,
  workspaceId,
  params,
  context,
) => {
  const input = params as {
    name: string;
    version: number;
    reviewedDigest: string;
    confirmedOrdinals?: number[];
    workerGates?: Record<string, string[]>;
    adminProposalSegmentId?: string;
  };
  if (!context?.principalId) throw new Error('install_pack: no calling principal in context');
  // `channel: 'human'`: the person installing is the one confirming any widening item (I-A4).
  if (context.channel !== 'human')
    throw new Error('install_pack: invoked outside the human channel');
  // A confirmation of an authority-widening item is a person's (I-A4, the same rule as
  // `roll_back_change_segment` and `attest_fact`): a *service* Principal's API key also
  // authenticates on the human channel, and a service is not a person. Since S11 AA1 (legacy 407)
  // the capability is `actsForPerson`, so dispatch refuses such a caller before this runs, and
  // the change-plan core checks the applier again; this stays as the handler's own statement.
  const confirmedOrdinals = input.confirmedOrdinals ?? [];
  if (confirmedOrdinals.length > 0 && context.principal?.kind !== 'human') {
    throw new ForbiddenError(
      'install_pack: only a person (a human Principal on the human channel) can confirm an authority-widening change',
    );
  }
  const registry = await loadPackRegistry();
  // S11 AA5g-2: an install answering an admin proposal segment addressed here — opened (locked,
  // checked to ask for exactly this pack and version) before anything is installed.
  const answering =
    input.adminProposalSegmentId === undefined
      ? null
      : await openPackInstallSegment(client, workspaceId, input.adminProposalSegmentId, {
          name: input.name,
          version: input.version,
          digest:
            registry.get(input.name)?.versions.find((v) => v.version === input.version)?.digest ??
            null,
        });
  const installed = await installPack(client, workspaceId, context.principalId, registry, {
    name: input.name,
    version: input.version,
    reviewedDigest: input.reviewedDigest,
    confirmedOrdinals,
    workerGates: workerGateChoice(input.workerGates),
    ...(answering !== null ? { adminProposal: answering.origin } : {}),
  });
  if (answering !== null) {
    // Already up to date: nothing was recorded, so nothing answers the segment (reject it).
    if (installed.segmentId === null) {
      throw new AdminProposalSegmentUnchangedError(answering.segmentId);
    }
    await markPackInstallSegmentApplied(
      client,
      workspaceId,
      context.principalId,
      answering.segmentId,
      installed.segmentId,
    );
  }
  const result: PackInstallResultWire = {
    pack: await toPackWire(client, workspaceId, registry, installed.state),
    segmentId: installed.segmentId,
    verification: null,
  };
  const { segmentId } = installed;
  if (!segmentId) return { result };
  const principalId = context.principalId;
  const { entry } = installed.state;
  return {
    result,
    resourceType: 'change_segment',
    resourceId: segmentId,
    ...(answering !== null
      ? { auditPayload: { adminProposalSegmentId: answering.segmentId } }
      : {}),
    // S11 P1-E: once the install has committed, verify it once — as the person who installed,
    // recorded as `trigger: system` — in a transaction of its own, so the gate probes run after the
    // install's locks are gone. The install stands whatever happens here.
    afterCommit: async (pool) => ({
      ...result,
      ...(await verifyAfterInstall(pool, workspaceId, principalId, segmentId, registry, entry)),
    }),
  };
};

/** The install's first verification (see `installPackHandler`) and the pack read again after it
 *  (its components' records now carry the run's status); nothing when the run could not be made —
 *  logged, never thrown: the install is committed, and the owner can verify it again from its
 *  record. */
async function verifyAfterInstall(
  pool: PoolLike,
  workspaceId: string,
  principalId: string,
  segmentId: string,
  registry: PackRegistry,
  entry: PackEntry,
): Promise<Pick<PackInstallResultWire, 'pack' | 'verification'> | Record<string, never>> {
  try {
    const inTransaction: InChangeTransaction = (fn) =>
      withWorkspace(pool, { workspaceId, principalId }, fn);
    // Legacy 1074 (site 2): the gates are probed between the run's transactions, never under the
    // segment's lock (`verifyChangeSegment`).
    const { verification } = await verifyChangeSegment(inTransaction, workspaceId, {
      segmentId,
      verifiedBy: principalId,
      trigger: 'system',
      checkRequirements: (client) => sourceRequirementsChecker(client, workspaceId),
    });
    return await inTransaction(async (client) => ({
      pack: await toPackWire(
        client,
        workspaceId,
        registry,
        await loadPackState(client, workspaceId, entry),
      ),
      verification: toChangeVerificationWire(verification),
    }));
  } catch (err) {
    console.error(
      `[kernel] install_pack: verifying segment ${segmentId} after the install failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return {};
  }
}

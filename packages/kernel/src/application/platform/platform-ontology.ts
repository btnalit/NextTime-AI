import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withWorkspace } from '../../adapters/db/pool.js';
import { writeAudit } from '../../substrate/audit/index.js';
import {
  type OntologyDefinition,
  loadPlatformMetaDefinition,
  syncPlatformMetaOntology,
} from '../../substrate/ontology/index.js';
import { getOrCreateKernelServicePrincipal } from '../task/planning-task.js';

/**
 * Legacy 530 / 304: at the kernel's start, every workspace's platform-meta ontology is brought up to
 * what this release declares (`syncPlatformMetaOntology` has the rule, and why publishing a version
 * rather than exempting the kernel's writes from the guard). Started by the background services
 * before anything else they run, so no gate observation is written against the older declaration.
 */

/** The Principal a workspace's platform-meta update is published by. Internal (`__…__`): off the
 *  Members page, and no Handle is issued for it. */
export const PLATFORM_ONTOLOGY_PRINCIPAL_DISPLAY_NAME = '__platform_ontology__';

/** The audit row each update leaves. Its own action, not `publish_ontology_version`: that one says a
 *  person published a draft (I16 checks it was the human channel). */
export const PLATFORM_META_PUBLISHED_AUDIT_ACTION = 'ontology.platform_meta_published';

export interface SyncPlatformOntologiesResult {
  /** Workspaces a version was published in. */
  readonly updated: readonly string[];
  /** Workspaces whose update failed and was rolled back; the next start tries again. */
  readonly failed: readonly string[];
}

/** One transaction per workspace, so one that cannot be updated (another ontology family already
 *  owns a name the platform adds, say) is logged and keeps no other from its update. Throws only
 *  when the declaration or the list of workspaces cannot be read. */
export async function syncPlatformOntologies(
  pool: Pool,
  options: { readonly ontologyDir?: string } = {},
): Promise<SyncPlatformOntologiesResult> {
  const shipped = await loadPlatformMetaDefinition(options.ontologyDir);
  const workspaces = await pool.query<{ id: string }>(
    'select id from workspaces order by created_at, id',
  );
  const updated: string[] = [];
  const failed: string[] = [];
  for (const { id: workspaceId } of workspaces.rows) {
    try {
      const published = await withWorkspace(
        pool,
        { workspaceId, principalId: randomUUID() },
        (client) => syncOne(client, workspaceId, shipped),
      );
      if (published) updated.push(workspaceId);
    } catch (err) {
      failed.push(workspaceId);
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'platform ontology: workspace not updated',
          workspaceId,
          error: String(err),
        }),
      );
    }
  }
  return { updated, failed };
}

async function syncOne(
  client: PoolClient,
  workspaceId: string,
  shipped: OntologyDefinition,
): Promise<boolean> {
  const published = await syncPlatformMetaOntology(client, workspaceId, shipped, () =>
    getOrCreateKernelServicePrincipal(
      client,
      workspaceId,
      PLATFORM_ONTOLOGY_PRINCIPAL_DISPLAY_NAME,
    ),
  );
  if (published === null) return false;
  const { row, added } = published;
  await writeAudit(client, {
    workspaceId,
    actorPrincipalId: row.proposedBy,
    action: PLATFORM_META_PUBLISHED_AUDIT_ACTION,
    resourceType: 'ontology_version',
    resourceId: row.id,
    payload: { version: row.version, added },
  });
  return true;
}

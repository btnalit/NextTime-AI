import type { PoolClient } from 'pg';
import {
  entryTurnModel,
  readAgentPolicy,
  readAgentProfile,
  resolveProfileModel,
} from '../../governance/agent-profile/index.js';
import {
  ModelsCatalogUnavailableError,
  readModelCatalog,
} from '../gateway/models-catalog-handler.js';
import { definitionModel, getPublishedEntryDefinition } from '../worker/index.js';

/**
 * application/attachment/model (C-005 AT3; docs/console-backend-followup-design-2026-12-03.md
 * §4.7 item 4): whether the model a person's entry agent uses can see images — an image is given
 * to that model with the prompt, so one it could not see is refused at the upload
 * (`model_no_vision`), not left for the model to fail on.
 *
 * The model is the one the agent's next Turn starts with (`entryTurnModel`, as
 * `AgentHostRuntime` resolves it): the person's own within the workspace's policy, else the
 * published entry WorkerDefinition's. It sees images when the model catalog says so
 * (`list_models`' `vision`, legacy 1012: an administrator marks it on the provider). Everything
 * else counts as a model that cannot: no model named (the runtime's own default, which the
 * platform does not know), a model the catalog does not list, a catalog that cannot be read — the
 * platform gives an image only to a model it knows takes one.
 *
 * Read as the person, in their transaction (their AgentProfile is theirs; the policy and the
 * published definition are the workspace's).
 */
export async function entryAgentModel(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
): Promise<string | undefined> {
  const profile = await readAgentProfile(client, workspaceId, principalId);
  const policy = await readAgentPolicy(client, workspaceId);
  const own = resolveProfileModel(profile, policy);
  if (own) return own;
  const definition = await getPublishedEntryDefinition(client, workspaceId);
  return entryTurnModel(own, definition === null ? undefined : definitionModel(definition));
}

/** Whether `model` takes images, by the catalog (`env`'s `models.json`); `false` for no model, one
 *  the catalog does not list, or a catalog that cannot be read (see the module comment). */
export async function modelSeesImages(
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (model === undefined) return false;
  let catalog: Awaited<ReturnType<typeof readModelCatalog>>;
  try {
    catalog = await readModelCatalog(env, { withHealth: false });
  } catch (err) {
    if (err instanceof ModelsCatalogUnavailableError) return false;
    throw err;
  }
  return catalog.some((entry) => entry.id === model && entry.vision);
}

/** Whether the model `principalId`'s entry agent uses can see images (see the module comment). */
export async function entryAgentSeesImages(
  client: PoolClient,
  workspaceId: string,
  principalId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  return modelSeesImages(await entryAgentModel(client, workspaceId, principalId), env);
}

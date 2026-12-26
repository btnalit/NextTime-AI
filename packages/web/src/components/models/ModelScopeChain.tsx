import type { ReactNode } from 'react';
import type { AgentPolicy } from '../../lib/agent-profile.js';
import type { ModelRow } from '../../lib/governance.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { RouteLink } from '../kit/route-link.js';

/** A read this page made: `undefined` while it runs, `null` when it failed. */
type Read<T> = T | null | undefined;

export interface ModelScopeChainProps {
  /** The platform's catalog (`list_models`). */
  readonly models: Read<readonly ModelRow[]>;
  /** The workspace's own range and default (`get_agent_policy`). */
  readonly policy: Read<AgentPolicy>;
  /** Whether the reader sets the workspace's range (`set_agent_policy`): that layer is then the
   *  one marked as theirs, and otherwise their own choice is. `null` until the role is known. */
  readonly setsWorkspace: boolean | null;
}

type ScopeKey = 'catalog' | 'workspace' | 'personal';

const UNREAD = { zh: '没读到，刷新页面再看', en: 'Could not be read; reload the page' };

function catalogText(models: Read<readonly ModelRow[]>, t: Translate): string {
  if (models === undefined) return t('正在读取…', 'Reading…');
  if (models === null) return t(UNREAD.zh, UNREAD.en);
  return t(
    `${models.length} 个模型，由平台管理员接入，就是下面的清单`,
    `${models.length} model(s) a platform admin connected — the list below`,
  );
}

function workspaceText(
  policy: Read<AgentPolicy>,
  models: Read<readonly ModelRow[]>,
  t: Translate,
): string {
  if (policy === undefined) return t('正在读取…', 'Reading…');
  if (policy === null) return t(UNREAD.zh, UNREAD.en);
  const fallback =
    policy.defaultModel === null
      ? t('没设默认模型', 'no default model set')
      : t(`默认 ${policy.defaultModel}`, `default ${policy.defaultModel}`);
  if (policy.allowedModels.length === 0) {
    return t(
      `不限制，平台的模型都能用 · ${fallback}`,
      `Unrestricted, every platform model · ${fallback}`,
    );
  }
  const gone = models
    ? policy.allowedModels.filter((id) => !models.some((model) => model.id === id)).length
    : 0;
  const count = policy.allowedModels.length;
  return gone > 0
    ? t(
        `允许 ${count} 个，其中 ${gone} 个平台已经没有 · ${fallback}`,
        `${count} allowed, ${gone} of them no longer on the platform · ${fallback}`,
      )
    : t(`允许 ${count} 个 · ${fallback}`, `${count} allowed · ${fallback}`);
}

/**
 * components/models/ModelScopeChain: 模型与配额's answer to "which models can this person use, and
 * who decides?" (refactor plan §4.5; redrawn in batch 9b after design 7cf6e227 §02). Three layers,
 * widest first, each choosing only within the one before, with what each allows now. The design
 * draws five; they are not five layers:
 * - 平台 · 工作区 and this page's 智能体策略 write the same list: a platform admin's
 *   `set_allowed_models` and the owner's `set_agent_policy` both write the workspace's
 *   `agent_policies.allowed_models`, each checked only against the catalog, and the later write
 *   wins. Drawn as two layers, the chain told a platform admin they set a ceiling the owner then
 *   narrows, which the kernel does not do — so it is one layer with two ways in.
 * - The chat header's switch writes the same personal choice 我的智能体 does
 *   (`set_agent_profile{model}`, `chat/ModelSwitcher`): the last layer's second way in.
 *
 * Every link is a `RouteLink` with `whenRefused="hide"` (D9): the platform pages show for a
 * platform admin alone.
 */
export function ModelScopeChain({ models, policy, setsWorkspace }: ModelScopeChainProps) {
  const t = useT();
  const mine: ScopeKey | null =
    setsWorkspace === null ? null : setsWorkspace ? 'workspace' : 'personal';
  const steps: readonly {
    readonly key: ScopeKey;
    readonly label: string;
    readonly now: string;
    readonly links: ReactNode;
  }[] = [
    {
      key: 'catalog',
      label: t('平台供给', 'Platform supply'),
      now: catalogText(models, t),
      links: (
        <RouteLink
          href={hrefs.platformModels()}
          whenRefused="hide"
          className="link-inline"
          testId="model-scope-link-providers"
        >
          {t('平台 · 模型与供应商', 'Platform · Models & providers')}
        </RouteLink>
      ),
    },
    {
      key: 'workspace',
      label: t('本工作区允许', 'Allowed in this workspace'),
      now: workspaceText(policy, models, t),
      links: (
        <>
          {setsWorkspace === true ? (
            <a
              href={hrefs.modelsTab('agent')}
              className="link-inline"
              data-testid="model-scope-link-policy"
            >
              {t('你在「智能体策略」里改', 'You set it under Agent policy')}
            </a>
          ) : null}
          <RouteLink
            href={hrefs.platformWorkspaces()}
            whenRefused="hide"
            className="link-inline"
            testId="model-scope-link-workspaces"
          >
            {t('平台 · 工作区', 'Platform · Workspaces')}
          </RouteLink>
        </>
      ),
    },
    {
      key: 'personal',
      label: t('个人选择', 'Personal choice'),
      now: t(
        '每人在上面的范围里选自己的，下一轮对话起生效',
        'Each person picks within the range above, from their next turn',
      ),
      links: (
        <>
          <RouteLink
            href={hrefs.agent()}
            whenRefused="hide"
            className="link-inline"
            testId="model-scope-link-agent"
          >
            {t('设置 · 我的智能体', 'Settings · My Agent')}
          </RouteLink>
          <RouteLink
            href={hrefs.chats()}
            whenRefused="hide"
            className="link-inline"
            testId="model-scope-link-chats"
          >
            {t('对话页头', 'A chat’s header')}
          </RouteLink>
        </>
      ),
    },
  ];
  return (
    <section className="model-scope" aria-labelledby="model-scope-title" data-testid="model-scope">
      <h2 id="model-scope-title" className="visually-hidden">
        {t('模型从哪里来', 'Where models come from')}
      </h2>
      <ol className="model-scope-steps">
        {steps.map((step, index) => (
          <li
            key={step.key}
            className="model-scope-step"
            data-mine={mine === step.key ? 'true' : undefined}
            data-testid={`model-scope-${step.key}`}
          >
            <span className="model-scope-index" aria-hidden="true">
              {index + 1}
            </span>
            <span className="model-scope-label">{step.label}</span>
            <span className="model-scope-now">{step.now}</span>
            <span className="model-scope-links">{step.links}</span>
          </li>
        ))}
      </ol>
      <p className="model-scope-foot">
        {t(
          '后一层只能在前一层允许的范围里选。选的模型后来不在范围里了，下一轮对话回到工作区的默认模型。',
          'Each layer chooses only within the one before it. When a chosen model falls out of range, the next turn goes back to the workspace’s default model.',
        )}
      </p>
    </section>
  );
}

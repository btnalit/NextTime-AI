import type { ReactNode } from 'react';
import { type Translate, useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import { RouteLink } from '../kit/route-link.js';

type ScopeKey = 'catalog' | 'workspace' | 'personal';

interface ScopeStep {
  readonly key: ScopeKey;
  readonly zh: string;
  readonly en: string;
  readonly subZh: string;
  readonly subEn: string;
  /** Shown on this page (模型与配额): its 模型 card, its 工作区策略 card. */
  readonly here: boolean;
}

/**
 * The three layers a model is chosen in, widest first; each chooses only within the one before.
 * The refactor plan (§3.2) counted five places a model shows up, and they are not five layers:
 * - 平台 · 工作区 and this page's 工作区策略 card write the same list: a platform admin's
 *   `set_allowed_models` and the owner's `set_agent_policy` both write the workspace's
 *   `agent_policies.allowed_models`, each checked only against the catalog, and the later write
 *   wins. Drawn as two layers, the chain told a platform admin they set a ceiling the owner then
 *   narrows, which the kernel does not do — so it is one layer with two ways in.
 * - The chat header's switch writes the same personal choice 我的智能体 does
 *   (`set_agent_profile{model}`, `chat/ModelSwitcher`): the last layer's second way in.
 */
const STEPS: readonly ScopeStep[] = [
  {
    key: 'catalog',
    zh: '平台目录',
    en: 'Platform catalog',
    subZh: '平台接入的全部模型，就是下方「模型」。',
    subEn: 'Every model the platform connects — the Models list below.',
    here: true,
  },
  {
    key: 'workspace',
    zh: '本工作区可选',
    en: 'Allowed in this workspace',
    subZh: '一份名单，平台管理员和所有者都能改，后改的为准；所有者在下方定默认模型。',
    subEn:
      'One list a platform admin or the owner can change — the later change stands; the owner sets the default below.',
    here: true,
  },
  {
    key: 'personal',
    zh: '个人选择',
    en: 'Personal choice',
    subZh: '每人在范围内选自己的，下一轮起生效。',
    subEn: 'Each person picks within it; it applies from their next turn.',
    here: false,
  },
];

/** Where each layer is set. Every link is a `RouteLink` with `whenRefused="hide"` (D9): a reader
 *  who cannot open the page is not offered it — the two platform pages are a platform admin's. */
function stepLinks(key: ScopeKey, t: Translate): ReactNode {
  switch (key) {
    case 'catalog':
      return (
        <RouteLink
          href={hrefs.platformModels()}
          whenRefused="hide"
          className="link-inline"
          testId="model-scope-link-providers"
        >
          {t('模型与供应商', 'Models & providers')}
        </RouteLink>
      );
    case 'workspace':
      return (
        <RouteLink
          href={hrefs.platformWorkspaces()}
          whenRefused="hide"
          className="link-inline"
          testId="model-scope-link-workspaces"
        >
          {t('平台 · 工作区', 'Platform · Workspaces')}
        </RouteLink>
      );
    case 'personal':
      return (
        <>
          <RouteLink
            href={hrefs.agent()}
            whenRefused="hide"
            className="link-inline"
            testId="model-scope-link-agent"
          >
            {t('我的智能体', 'My Agent')}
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
      );
  }
}

/**
 * components/models/ModelScopeChain: 模型与配额's answer to "which models can this person use,
 * and who decides?" (console redesign batch 5, refactor plan §4.5: 页头加一行范围说明，链到平台
 * 供给和个人选择). Models are named in five places across the console and chosen in three layers;
 * no page drew that chain before. Each layer links to where it is set — a link only for a reader
 * who can open it, so a member sees the chain and the two places they choose, and a platform admin
 * also sees the two platform pages.
 */
export function ModelScopeChain() {
  const t = useT();
  return (
    <section className="model-scope" aria-labelledby="model-scope-title" data-testid="model-scope">
      <div className="model-scope-head">
        <h2 id="model-scope-title" className="model-scope-title">
          {t('模型从哪里来', 'Where models come from')}
        </h2>
        <p className="model-scope-lead">
          {t(
            '后一层只能在前一层允许的范围里选。',
            'Each layer can only choose within the one before it.',
          )}
        </p>
      </div>
      <ol className="model-scope-steps">
        {STEPS.map((step, index) => {
          return (
            <li
              key={step.key}
              className="model-scope-step"
              data-here={step.here ? 'true' : undefined}
              data-testid={`model-scope-${step.key}`}
            >
              <span className="model-scope-index" aria-hidden="true">
                {index + 1}
              </span>
              <span className="model-scope-text">
                <span className="model-scope-label">
                  {t(step.zh, step.en)}
                  {step.here ? (
                    <span className="model-scope-here">{t('本页', 'This page')}</span>
                  ) : null}
                </span>
                <span className="model-scope-sub">{t(step.subZh, step.subEn)}</span>
                <span className="model-scope-links">{stepLinks(step.key, t)}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

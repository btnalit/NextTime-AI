import type {
  LlmProviderListWire,
  LlmProviderTestResultWire,
  LlmProviderWire,
  PlatformWorkspaceWire,
} from '@nexttime/shared';
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '@nexttime/shared';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCapabilityList } from '../../hooks/useCapability.js';
import { useResource } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import type { ModelRow } from '../../lib/governance.js';
import { useT } from '../../lib/i18n.js';
import { LlmAdminClient, llmAdminErrorMessage } from '../../lib/llm-admin.js';
import { breadcrumbFor } from '../../lib/nav.js';
import {
  explainUpstreamError,
  modelPriceText,
  modelPriceTiersText,
} from '../../lib/provider-form.js';
import {
  contextWindowUnknown,
  modelLimitsText,
  shortContextText,
  tokensText,
} from '../../lib/provider-limits.js';
import { providerStatus } from '../../lib/provider-status.js';
import { hrefs, readNewProviderPreset, readProviderPreset } from '../../lib/router.js';
import { sameNameIds } from '../../lib/same-name.js';
import { Confirm } from '../kit/confirm.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { DrawerSection, DrawerSections } from '../kit/drawer-section.js';
import { InfoLabel } from '../kit/info-tip.js';
import { InlineError } from '../kit/inline-error.js';
import { ModelHealthTag } from '../kit/model-health.js';
import { PageHeader } from '../kit/page-header.js';
import { RowMenu } from '../kit/row-menu.js';
import { SameNameId } from '../kit/same-name-id.js';
import { DashboardCard } from '../kit/section.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Button } from '../ui/Button.js';
import { Drawer } from '../ui/Drawer.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { Select } from '../ui/Field.js';
import { Icon } from '../ui/Icon.js';
import { Notice } from '../ui/Notice.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StatusChip } from '../ui/StatusChip.js';
import { useToast } from '../ui/Toast.js';
import { type DrawerState, useProviderActions } from './models/useProviderActions.js';
import { CredentialState } from './providers/CredentialState.js';
import { DefaultModelControl } from './providers/DefaultModelControl.js';
import { ProviderForm } from './providers/ProviderForm.js';
import { ProviderSecretForm } from './providers/ProviderSecretForm.js';
import { ProviderTestResult } from './providers/ProviderTestResult.js';

const DEFAULT_CONTEXT_TEXT = tokensText(DEFAULT_CONTEXT_WINDOW_TOKENS);

/** The statuses the provider's last test decided whose reason the status label does not already
 *  say (`lib/provider-status`): `key_rejected`'s own detail already is "the provider refused the
 *  key", so the explained 401 would only repeat it. */
const TEST_DECIDED_STATUSES: ReadonlySet<string> = new Set(['test_failed', 'tools_failed']);

export interface PlatformModelsPageProps {
  readonly http: CapabilityCaller;
  /** Test seam: the `fetch` the llm-admin client uses for `/api/llm-admin/*`. */
  readonly fetchImpl?: typeof fetch;
}

type ConfirmState =
  | { readonly kind: 'none' }
  | { readonly kind: 'disable'; readonly provider: LlmProviderWire }
  | { readonly kind: 'enable'; readonly provider: LlmProviderWire }
  | { readonly kind: 'delete'; readonly provider: LlmProviderWire };

const API_LABEL: Readonly<
  Record<LlmProviderWire['api'], { readonly zh: string; readonly en: string }>
> = {
  'openai-completions': {
    zh: 'OpenAI 兼容 · completions 接口',
    en: 'OpenAI-compatible · completions',
  },
  'openai-responses': { zh: 'OpenAI 兼容 · responses 接口', en: 'OpenAI-compatible · responses' },
  'anthropic-messages': { zh: 'Anthropic · messages', en: 'Anthropic · messages' },
};

/**
 * components/platform/PlatformModelsPage: 模型与供应商 Models & providers (`#/platform/models`,
 * S6-B — docs/console-completion-plan.md §5.4; docs/platform-admin-design.md §6.2). The platform
 * side of the model catalog: every provider llm-proxy knows (the operator's `llm-providers.yaml`
 * plus the console-managed store), 新增 / 编辑 in a drawer, 测试调用 (one completion + one tool-call
 * round trip, the plan's acceptance), 停用 / 启用 behind a `kit/confirm` `medium` popover (S8 W1-A7,
 * anchored to the row's own button) and 删除 (store rows only) behind an `irreversible` one, and
 * the honest credential state per row.
 *
 * Data path: `lib/llm-admin.ts` — `issue_llm_admin_token` for a 5-minute JWT, then llm-proxy's
 * admin endpoints directly through caddy `/api/llm-admin/*`. Nothing here goes through a kernel
 * capability except the token mint. The page shows the honest credential state
 * (`credentialPresent`/`credentialSource`) and lets an administrator set/replace/clear a
 * provider's key directly (S7-A, docs/STATUS.md 维护者决定 2026-09-22 ①: no approval flow —
 * `providers/ProviderSecretForm.tsx`, in the detail drawer) as an alternative to the operator step
 * of setting `apiKeyEnv` in `secrets/llm-proxy.env`; a console key always takes priority. The typed
 * key itself never round-trips back through this page — every response uses `LlmProviderWire`,
 * which has no field for one.
 *
 * The workspace side stays "只选不配": after a change here the proxy rewrites `models.json`, so
 * `list_platform_models` (工作区 page's model picker) and every new agent container see the new
 * provider's models; the workspace's own 模型与配额 page (`ModelsPage`) keeps choosing from that
 * projection. Uses `useResource` rather than `useCapability` because the list is not a
 * capability call (no `/api/cap` cache key to invalidate).
 */
export function PlatformModelsPage({ http, fetchImpl }: PlatformModelsPageProps) {
  const t = useT();
  const toast = useToast();
  const client = useMemo(() => new LlmAdminClient(http, { fetchImpl }), [http, fetchImpl]);
  const list = useResource<LlmProviderListWire>(
    useCallback(() => client.listProviders(), [client]),
  );
  const [drawer, setDrawer] = useState<DrawerState>(() =>
    readNewProviderPreset(window.location.hash) ? { kind: 'create' } : { kind: 'closed' },
  );
  // Audit P0-3: the overview's first-run step links straight to 新增供应商. The query is dropped
  // once read, so closing the drawer and reloading does not open it again; a link followed while
  // this page is already mounted opens it too.
  // A model picker's next step (kit/model-health) links here with `?provider=<id>`: that
  // provider's drawer opens once the list has loaded, on its 连通性测试 and 密钥 sections.
  const [providerPreset, setProviderPreset] = useState<string | null>(() =>
    readProviderPreset(window.location.hash),
  );
  useEffect(() => {
    function consume(): void {
      const presetProvider = readProviderPreset(window.location.hash);
      if (presetProvider) {
        setProviderPreset(presetProvider);
        window.history.replaceState(null, '', hrefs.platformModels());
        return;
      }
      if (!readNewProviderPreset(window.location.hash)) return;
      setDrawer({ kind: 'create' });
      window.history.replaceState(null, '', hrefs.platformModels());
    }
    consume();
    window.addEventListener('hashchange', consume);
    return () => window.removeEventListener('hashchange', consume);
  }, []);
  const [confirm, setConfirm] = useState<ConfirmState>({ kind: 'none' });
  const { testing, testResults, rowError, replaceRow, save, setEnabled, remove, runTest } =
    useProviderActions(client, drawer, list, setDrawer, toast, t);

  const providers = list.state.status === 'ready' ? list.state.data.items : [];
  const meta = list.state.status === 'ready' ? list.state.data : null;
  // DoD item 4: every write button greyed by a read-only store says why on hover; the Notice
  // below the header says what the operator has to run.
  const readOnlyTitle =
    meta?.storeWritable === false
      ? t('模型代理的状态目录不可写，暂时不能修改', 'The proxy state directory is read-only')
      : undefined;
  useEffect(() => {
    if (providerPreset === null || list.state.status !== 'ready') return;
    const target = list.state.data.items.find((row) => row.id === providerPreset);
    if (target) setDrawer({ kind: 'detail', provider: target });
    setProviderPreset(null);
  }, [providerPreset, list.state]);

  const drawerProvider =
    drawer.kind === 'edit' || drawer.kind === 'detail'
      ? (providers.find((row) => row.id === drawer.provider.id) ?? drawer.provider)
      : undefined;

  const providerActions = (provider: LlmProviderWire) => {
    const locked = meta?.storeWritable === false;
    // An unset credential does not stop a test: it says what the test will find.
    const testNote = !provider.enabled
      ? t('先启用它', 'Enable it first')
      : provider.credentialPresent
        ? undefined
        : provider.apiKeyEnv
          ? t(
              `${provider.apiKeyEnv} 未配置，测试会被拒绝`,
              `${provider.apiKeyEnv} not set, the test will be refused`,
            )
          : t(
              '没有配置任何凭证，测试会被拒绝',
              'no credential configured, the test will be refused',
            );
    const menu = (
      <RowMenu
        rowName={provider.displayName}
        busy={testing === provider.id}
        testId="provider-actions"
        items={[
          {
            id: 'details',
            label: t('详情', 'Details'),
            onSelect: () => setDrawer({ kind: 'detail', provider }),
            testId: 'provider-open',
          },
          {
            id: 'test',
            label: t('测试调用', 'Test'),
            onSelect: () => void runTest(provider),
            disabled: testing !== null || !provider.enabled,
            note: testNote,
            testId: 'provider-test',
          },
          {
            id: 'edit',
            label: t('编辑', 'Edit'),
            onSelect: () => setDrawer({ kind: 'edit', provider }),
            disabled: locked,
            note: readOnlyTitle,
            testId: 'provider-edit',
          },
          provider.enabled
            ? {
                id: 'disable',
                label: t('停用', 'Disable'),
                onSelect: () => setConfirm({ kind: 'disable', provider }),
                disabled: locked,
                note: readOnlyTitle,
                testId: 'provider-disable',
              }
            : {
                id: 'enable',
                label: t('启用', 'Enable'),
                onSelect: () => setConfirm({ kind: 'enable', provider }),
                disabled: locked,
                note: readOnlyTitle,
                testId: 'provider-enable',
              },
          ...(provider.source === 'store'
            ? [
                {
                  id: 'delete',
                  label: provider.overridesFile
                    ? t('删除覆盖', 'Drop override')
                    : t('删除', 'Delete'),
                  onSelect: () => setConfirm({ kind: 'delete', provider }),
                  disabled: locked,
                  note: readOnlyTitle,
                  danger: true,
                  testId: 'provider-delete',
                },
              ]
            : []),
        ]}
      />
    );
    return (
      <>
        {provider.enabled ? (
          <Confirm
            tier="medium"
            open={confirm.kind === 'disable' && confirm.provider.id === provider.id}
            onOpenChange={(open) =>
              setConfirm(open ? { kind: 'disable', provider } : { kind: 'none' })
            }
            anchor={menu}
            title={t('停用供应商', 'Disable provider')}
            description={t(
              '模型代理会立即停止转发它，它的模型从模型目录里消失；用到这些模型的对话会失败，直到重新启用。',
              'The proxy 404s it at once and it leaves models.json; chats on its models fail until re-enabled.',
            )}
            target={provider.displayName}
            impact={[
              t(
                `${provider.models.length} 个模型不再可用`,
                `${provider.models.length} model(s) become unavailable`,
              ),
              provider.source === 'file'
                ? t(
                    '在代理存储里建一条覆盖记录，yaml 不改',
                    'creates an override; the yaml is untouched',
                  )
                : t('保留记录，可随时启用', 'the record is kept and can be re-enabled'),
            ]}
            confirmLabel={t('停用', 'Disable')}
            danger
            onConfirm={() => setEnabled(provider, false)}
            testId="provider-disable-confirm"
          />
        ) : (
          <Confirm
            tier="medium"
            open={confirm.kind === 'enable' && confirm.provider.id === provider.id}
            onOpenChange={(open) =>
              setConfirm(open ? { kind: 'enable', provider } : { kind: 'none' })
            }
            anchor={menu}
            title={t('启用供应商', 'Enable provider')}
            target={provider.displayName}
            confirmLabel={t('启用', 'Enable')}
            onConfirm={() => setEnabled(provider, true)}
            testId="provider-enable-confirm"
          />
        )}
        {provider.source === 'store' ? (
          <Confirm
            tier="irreversible"
            open={confirm.kind === 'delete' && confirm.provider.id === provider.id}
            onOpenChange={(open) =>
              setConfirm(open ? { kind: 'delete', provider } : { kind: 'none' })
            }
            title={
              provider.overridesFile
                ? t('删除覆盖记录', 'Drop override')
                : t('删除供应商', 'Delete provider')
            }
            description={
              provider.overridesFile
                ? t(
                    '恢复为主机 llm-providers.yaml 里的同名条目。',
                    'The host yaml entry becomes visible again.',
                  )
                : t(
                    '从模型代理里删除这个供应商，它的模型也从模型目录里移除；工作区里对这些模型的勾选会失效。',
                    'Removes the record from the proxy store and rewrites models.json; workspace selections of its models stop working.',
                  )
            }
            target={provider.id}
            impact={[
              t(`${provider.models.length} 个模型`, `${provider.models.length} model(s)`),
              t('写入平台审计', 'recorded in the platform audit'),
            ]}
            confirmLabel={t('删除', 'Delete')}
            onConfirm={() => remove(provider)}
            testId="provider-delete-confirm"
          />
        ) : null}
      </>
    );
  };

  // S8 W1-A4 (audit S3: "1440 下供应商表也溢出" — too many columns to ever fit one screen, even
  // wide). `layout="sticky"`: 供应商/状态/操作 pin left at every width; the rest scrolls
  // horizontally underneath. Defined inline (not a top-level `xColumns(...)` factory like the
  // Users/Workspaces pages use) — this table's cells close over enough page state
  // (testResults/rowError/testing/meta/setDrawer/setConfirm/runTest) that a factory's parameter
  // list would be longer than the columns themselves.
  const providerColumns: readonly DataTableColumn<LlmProviderWire>[] = [
    {
      id: 'provider',
      header: t('供应商', 'Provider'),
      priority: 'primary',
      width: 200,
      cell: (provider) => (
        <>
          <span data-testid="provider-name">{provider.displayName}</span>
          {provider.displayName !== provider.id ? (
            <div className="mono text-3 text-small">{provider.id}</div>
          ) : null}
          {rowError && rowError.id === provider.id ? (
            <div className="whitespace-normal">
              <InlineError error={rowError.error} testId="provider-row-error" />
            </div>
          ) : null}
        </>
      ),
    },
    {
      id: 'status',
      header: t('状态', 'Status'),
      priority: 'high',
      width: 140,
      cell: (provider) => {
        const lastTest = testResults[provider.id] ?? provider.lastTest;
        const status = providerStatus(provider, lastTest);
        // Legacy 1193: a model whose context window neither the provider nor an administrator gave
        // is taken for a short one. Here and not beside the model count: that column scrolls out of
        // sight. (`modelLimits` is absent from an earlier release's llm-proxy.)
        const unknown = (provider.modelLimits ?? [])
          .filter(contextWindowUnknown)
          .map(({ modelId }) => modelId);
        return (
          <span className="flex flex-col items-start gap-1">
            <InfoLabel
              className={`chip chip-s chip-${status.tone}`}
              testId="provider-enabled-chip"
              data={{ 'data-status': status.kind, 'data-tone': status.tone }}
              tip={[
                t(status.detailZh, status.detailEn),
                status.adminNextZh ? t(status.adminNextZh, status.adminNextEn ?? '') : null,
                // Only a status the last test decided gets that test's reason, and in the
                // viewer's language — "untested" after an edit must not quote an old 401.
                TEST_DECIDED_STATUSES.has(status.kind)
                  ? explainUpstreamError(lastTest?.error ?? null, t)
                  : null,
              ]
                .filter(Boolean)
                .join(' — ')}
            >
              {t(status.zh, status.en)}
            </InfoLabel>
            {unknown.length > 0 ? (
              <InfoLabel
                className="chip chip-s chip-warn"
                tip={t(
                  `${unknown.join('、')} 的上下文长度未知，先按 ${DEFAULT_CONTEXT_TEXT} token 算，对话会压缩得太早或太晚。点「测试调用」会自动读取；读不到就在「编辑」里每个模型下方填写。`,
                  `The context length of ${unknown.join(', ')} is unknown and taken as ${DEFAULT_CONTEXT_TEXT} tokens, so conversations are compacted too early or too late. Test reads it from the provider; if that finds nothing, enter it under each model in Edit.`,
                )}
                testId="provider-models-unknown-context"
              >
                {t(`${unknown.length} 个上下文未知`, `${unknown.length} with an unknown context`)}
              </InfoLabel>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'baseUrl',
      header: t('接口地址', 'Base URL'),
      cellClassName: 'text-small',
      cell: (provider) => (
        <>
          <span className="mono">{provider.upstreamBaseUrl}</span>
          <div className="text-3">{t(API_LABEL[provider.api].zh, API_LABEL[provider.api].en)}</div>
        </>
      ),
    },
    {
      id: 'models',
      header: t('模型', 'Models'),
      cell: (provider) => {
        // Legacy 967 stage 5: a model without a price has its calls recorded with no cost, so no
        // workspace's daily cost budget counts them — said where the administrator looks, with
        // where to set one (legacy 1104: the model rows of 编辑).
        const unpriced = provider.models.filter((m) => m.cost === null).map((m) => m.id);
        return (
          <span className="row-wrap">
            <span
              className="tag"
              title={provider.models.map((m) => m.id).join(', ')}
              data-testid="provider-models"
            >
              {provider.models.length}
            </span>
            {unpriced.length > 0 ? (
              <InfoLabel
                className="chip chip-s chip-warn"
                tip={t(
                  `${unpriced.join('、')} 没有价格：调用它们算不出花费，工作区的日成本上限管不到它们。在「编辑」里每个模型下方填价格。`,
                  `${unpriced.join(', ')} ${unpriced.length === 1 ? 'has' : 'have'} no price: the cost of their calls cannot be worked out, so no workspace’s daily cost budget covers them. Set a price under each model in Edit.`,
                )}
                testId="provider-models-unpriced"
              >
                {t(`${unpriced.length} 个没有价格`, `${unpriced.length} without a price`)}
              </InfoLabel>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'credential',
      header: t('凭证', 'Credential'),
      cell: (provider) => <CredentialState provider={provider} />,
    },
    {
      id: 'lastTest',
      header: t('最近测试', 'Last test'),
      cell: (provider) => {
        const lastTest = testResults[provider.id] ?? provider.lastTest;
        return lastTest ? (
          <StatusChip
            machine="serviceHealth"
            status={
              lastTest.completion === 'ok' && lastTest.toolCall === 'ok'
                ? 'ok'
                : lastTest.completion === 'ok'
                  ? 'degraded'
                  : 'down'
            }
            size="s"
            testId="provider-last-test-chip"
          />
        ) : (
          <span className="text-3 text-small">{t('未测试', 'untested')}</span>
        );
      },
    },
    {
      id: 'source',
      header: t('来源', 'Source'),
      cell: (provider) => (
        <span className="tag" data-testid="provider-source">
          {provider.source === 'file'
            ? 'yaml'
            : provider.overridesFile
              ? t('覆盖', 'yaml override')
              : t('控制台', 'console')}
        </span>
      ),
    },
  ];

  return (
    <div className="page" data-testid="platform-models-page">
      <PageHeader
        breadcrumb={breadcrumbFor('platformModels', t)}
        title={t('模型与供应商', 'Models & providers')}
        description={t(
          '智能体用的模型从哪里来；工作区只能从这里列出的模型里选。',
          'Where the agents’ models come from; workspaces pick only from the models listed here.',
        )}
        more={t(
          '模型代理里配置的供应商：名称、API 种类、接口地址、鉴权头、密钥、模型清单和是否启用；「测试调用」会做一次对话和一次工具调用。密钥只能写入和更换，保存后哪里都不再显示。',
          'The providers llm-proxy routes to: name, kind of API, base URL, auth header, key, models and whether each is enabled. Test makes one completion and one tool call. A key can be set and replaced; once saved it is shown nowhere.',
        )}
        primaryAction={
          // ux-lint-allow-disabled: the notice under this header says why, and what fixes it.
          <Button
            variant="primary"
            icon="plus"
            onClick={() => setDrawer({ kind: 'create' })}
            disabled={meta?.storeWritable === false}
            data-testid="provider-create"
          >
            {t('新增供应商', 'Add provider')}
          </Button>
        }
        actions={
          <Button
            variant="ghost"
            icon="refresh"
            onClick={() => void list.reload()}
            loading={list.state.status === 'ready' && list.state.refreshing}
            data-testid="providers-refresh"
          >
            {t('刷新', 'Refresh')}
          </Button>
        }
      />

      {meta && meta.storeWritable === false ? (
        <Notice tone="warn" testId="providers-store-unwritable">
          {t(
            '模型代理的状态目录不可写，新增 / 编辑 / 删除都会失败——请能登录主机的人运行 scripts/host-llm-proxy-init.sh 后 docker compose up -d --force-recreate llm-proxy。',
            'The proxy’s state directory is not writable; run scripts/host-llm-proxy-init.sh on the host, then recreate llm-proxy.',
          )}
        </Notice>
      ) : null}
      {meta?.modelsJsonError ? (
        <Notice tone="warn" testId="providers-models-json-error">
          {t(
            `最近一次重写 models.json 失败（${meta.modelsJsonError}）：代理已按新目录路由，但内核投影与新容器仍看旧文件——要能登录主机的人运行 scripts/host-llm-proxy-init.sh（config/ 归 10001）后重建 llm-proxy，或手动 make gen-models。`,
            `The last models.json rewrite failed (${meta.modelsJsonError}): the proxy routes the new catalog, but the kernel projection and new containers still see the old file; run scripts/host-llm-proxy-init.sh and recreate llm-proxy, or make gen-models.`,
          )}
        </Notice>
      ) : null}

      <section className="section" aria-labelledby="providers-title">
        <div className="section-header">
          <h2 id="providers-title">{t('供应商', 'Providers')}</h2>
          {meta?.modelsJsonWrittenAt ? (
            <span className="text-small text-3" data-testid="providers-models-json-written">
              {t('models.json 重写于 ', 'models.json rewritten ')}
              <time title={formatDateTime(meta.modelsJsonWrittenAt)}>
                {formatRelative(meta.modelsJsonWrittenAt, t)}
              </time>
            </span>
          ) : null}
        </div>
        {list.state.status === 'loading' ? (
          <SkeletonRows count={3} label="Loading providers" testId="providers-loading" />
        ) : list.state.status === 'error' ? (
          llmAdminErrorMessage(list.state.error, t) !== null ? (
            <div className="stack-s">
              <InlineError error={list.state.error} testId="providers-error" />
              <div>
                <Button
                  variant="secondary"
                  size="s"
                  icon="refresh"
                  onClick={() => void list.reload()}
                >
                  {t('重试', 'Retry')}
                </Button>
              </div>
            </div>
          ) : (
            <ErrorBanner
              error={list.state.error}
              title={t('无法加载供应商', 'Could not load the providers')}
              onRetry={() => void list.reload()}
              testId="providers-error"
            />
          )
        ) : providers.length === 0 ? (
          <EmptyState
            icon="cpu"
            title={t('还没有供应商', 'No providers yet')}
            body={t(
              '点“新增供应商”，或由能登录主机的人在 llm-providers.yaml 里配置。',
              'Add one here, or have the operator configure llm-providers.yaml on the host.',
            )}
            testId="providers-empty"
          />
        ) : (
          <DataTable
            columns={providerColumns}
            rowActions={providerActions}
            data={providers}
            getRowId={(provider) => provider.id}
            ariaLabel="Providers"
            layout="sticky"
            testId="providers-table"
            rowTestId={(provider) => `provider-row-${provider.id}`}
            rowDataAttrs={(provider) => ({ 'data-provider-id': provider.id })}
          />
        )}
      </section>

      <DefaultModelControl http={http} />

      <WorkspaceModelMatrix
        http={http}
        catalogKey={list.state.status === 'ready' ? catalogKey(providers) : null}
        onAddProvider={() => setDrawer({ kind: 'create' })}
      />

      <Drawer
        open={drawer.kind === 'create'}
        title={t('新增供应商', 'Add provider')}
        subtitle={t(
          '保存后模型代理立即开始转发它，它的模型出现在模型目录里。',
          'Routed by the proxy and written to models.json on save.',
        )}
        onClose={() => setDrawer({ kind: 'closed' })}
        wide
        testId="provider-create-drawer"
      >
        {drawer.kind === 'create' ? (
          <ProviderForm
            client={client}
            existingIds={providers.map((row) => row.id)}
            onEditExisting={(id) => {
              const provider = providers.find((row) => row.id === id);
              if (provider) setDrawer({ kind: 'edit', provider });
            }}
            onSubmit={(input, extras) => save(input, undefined, extras)}
            onCancel={() => setDrawer({ kind: 'closed' })}
          />
        ) : null}
      </Drawer>

      <Drawer
        open={drawer.kind === 'edit' && drawerProvider !== undefined}
        title={t(
          `编辑 ${drawerProvider?.displayName ?? ''}`,
          `Edit ${drawerProvider?.displayName ?? ''}`,
        )}
        subtitle={drawerProvider?.id}
        onClose={() => setDrawer({ kind: 'closed' })}
        wide
        testId="provider-edit-drawer"
      >
        {drawer.kind === 'edit' && drawerProvider ? (
          <ProviderForm
            initial={drawerProvider}
            client={client}
            onSubmit={(input, extras) => save(input, drawerProvider, extras)}
            onCancel={() => setDrawer({ kind: 'closed' })}
          />
        ) : null}
      </Drawer>

      <Drawer
        open={drawer.kind === 'detail' && drawerProvider !== undefined}
        title={drawerProvider?.displayName ?? ''}
        subtitle={drawerProvider?.id}
        onClose={() => setDrawer({ kind: 'closed' })}
        testId="provider-detail-drawer"
      >
        {drawer.kind === 'detail' && drawerProvider ? (
          // S8 W1-A11 (audit L8): the drawer's fixed sections — metadata / edit form (no
          // related-object links here; a provider references nothing else in the console).
          <DrawerSections>
            <DrawerSection title={t('元数据', 'Metadata')}>
              <dl className="definition-list">
                <dt>API</dt>
                <dd>{t(API_LABEL[drawerProvider.api].zh, API_LABEL[drawerProvider.api].en)}</dd>
                <dt>{t('接口地址', 'Base URL')}</dt>
                <dd className="mono">{drawerProvider.upstreamBaseUrl}</dd>
                <dt>{t('鉴权头', 'Auth header')}</dt>
                <dd className="mono">
                  {drawerProvider.authHeader}
                  {drawerProvider.authScheme ? `: ${drawerProvider.authScheme} <key>` : ': <key>'}
                </dd>
                <dt>{t('密钥环境变量', 'Key env var')}</dt>
                <dd className="mono">
                  {drawerProvider.apiKeyEnv ?? (
                    <span className="text-3">{t('（未配置）', '(none)')}</span>
                  )}
                </dd>
                <dt>{t('来源', 'Source')}</dt>
                <dd>
                  {drawerProvider.source === 'file'
                    ? t('llm-providers.yaml（主机，只读）', 'llm-providers.yaml (host, read-only)')
                    : drawerProvider.overridesFile
                      ? t('控制台覆盖 yaml 同名条目', 'console override of the yaml entry')
                      : t('控制台', 'console store')}
                </dd>
                {drawerProvider.updatedAt ? (
                  <>
                    <dt>{t('更新', 'Updated')}</dt>
                    <dd>
                      <time title={formatDateTime(drawerProvider.updatedAt)}>
                        {formatRelative(drawerProvider.updatedAt, t)}
                      </time>
                    </dd>
                  </>
                ) : null}
              </dl>
              <CredentialState provider={drawerProvider} withInstruction />
              <div className="stack-s">
                <span className="section-title">{t('模型', 'Models')}</span>
                <ul data-testid="provider-detail-models">
                  {drawerProvider.models.map((model) => (
                    <li key={model.id}>
                      <span className="mono">
                        {drawerProvider.id}/{model.id}
                      </span>
                      {model.displayName ? (
                        <span className="text-2"> — {model.displayName}</span>
                      ) : null}
                      {model.vision ? (
                        <span className="text-3" data-testid="provider-detail-model-vision">
                          {' '}
                          · {t('能看图', 'takes images')}
                        </span>
                      ) : null}
                      {/* Legacy 1104: each model's price, or that it has none, where the
                          administrator reads the provider; legacy 1138: and its volume tiers. */}
                      <span
                        className={model.cost === null ? 'text-warn' : 'text-3'}
                        data-testid="provider-detail-model-price"
                      >
                        {' '}
                        ·{' '}
                        {model.cost === null
                          ? t('没有价格', 'no price')
                          : `${modelPriceText(model.cost, t)}${modelPriceTiersText(model.cost.tiers, t)}`}
                      </span>
                      <ModelLimitsLine provider={drawerProvider} modelId={model.id} />
                    </li>
                  ))}
                </ul>
              </div>
            </DrawerSection>

            <DrawerSection title={t('连通性测试', 'Connectivity test')}>
              <ProviderTestPanel
                provider={drawerProvider}
                result={testResults[drawerProvider.id] ?? drawerProvider.lastTest}
                testing={testing === drawerProvider.id}
                busy={testing !== null}
                error={rowError && rowError.id === drawerProvider.id ? rowError.error : null}
                onTest={(model) => void runTest(drawerProvider, model)}
              />
            </DrawerSection>

            <DrawerSection title={t('密钥', 'Key')}>
              <ProviderSecretForm
                provider={drawerProvider}
                client={client}
                onUpdated={replaceRow}
              />
            </DrawerSection>

            <DrawerSection title={t('哪些工作区能用', 'Workspaces that may use it')}>
              <ProviderWorkspaces http={http} provider={drawerProvider} />
            </DrawerSection>
          </DrawerSections>
        ) : null}
      </Drawer>
    </div>
  );
}

/** How many workspaces the drawer names; the matrix on the page has them all. */
const WORKSPACES_NAMED = 8;

/** Batch 10c (design round 4 page 7): the workspaces whose allowed models reach this provider. An
 *  empty list allows every model. What a workspace may use, not what it called: the page has no
 *  read of use by provider. */
function ProviderWorkspaces({
  http,
  provider,
}: { readonly http: CapabilityCaller; readonly provider: LlmProviderWire }) {
  const t = useT();
  const workspaces = useCapabilityList<PlatformWorkspaceWire>(http, 'list_workspaces', {
    status: 'active',
    includeExpired: false,
  });
  if (workspaces.state.status === 'loading') {
    return <SkeletonRows count={1} label={t('正在加载工作区…', 'Loading workspaces')} />;
  }
  if (workspaces.state.status === 'error') {
    return (
      <ErrorBanner
        error={workspaces.state.error}
        title={t('无法加载工作区列表', 'Could not load the workspace list')}
        onRetry={() => void workspaces.reload()}
        testId="provider-workspaces-error"
      />
    );
  }
  const all = workspaces.state.data.items;
  const allowed = all.filter(
    ({ allowedModels }) =>
      allowedModels.length === 0 ||
      provider.models.some((model) => allowedModels.includes(`${provider.id}/${model.id}`)),
  );
  const same = sameNameIds(
    all,
    (row) => row.id,
    (row) => row.name,
  );
  const rest = allowed.length - WORKSPACES_NAMED;
  return (
    <p className="m-0 text-small" data-testid="provider-workspaces">
      {!provider.enabled
        ? t(
            '停用期间哪个工作区都用不了；启用后按各工作区允许的模型。',
            'No workspace while it is disabled; once enabled, by each workspace’s allowed models.',
          )
        : allowed.length === 0
          ? t('没有工作区允许它的模型。', 'No workspace allows its models.')
          : t(`${allowed.length} 个：`, `${allowed.length}: `)}
      {provider.enabled
        ? allowed.slice(0, WORKSPACES_NAMED).map((workspace, index) => (
            <Fragment key={workspace.id}>
              {index > 0 ? t('、', ', ') : ''}
              {workspace.name}
              <SameNameId id={workspace.id} same={same} />
            </Fragment>
          ))
        : null}
      {provider.enabled && rest > 0
        ? t(
            `，还有 ${rest} 个，都在本页的「每个工作区能用哪些模型」里。`,
            `, and ${rest} more, all under “Which models each workspace may use” on this page.`,
          )
        : null}
    </p>
  );
}

/** Legacy 1193: a model's context window, output limit and compaction line under it in the detail
 *  drawer, each with where it came from. */
function ModelLimitsLine({
  provider,
  modelId,
}: { readonly provider: LlmProviderWire; readonly modelId: string }) {
  const t = useT();
  const limits = provider.modelLimits?.find((entry) => entry.modelId === modelId);
  if (!limits) return null;
  const short = shortContextText(limits, t);
  return (
    <div
      className={`text-small ${contextWindowUnknown(limits) ? 'text-warn' : 'text-3'}`}
      data-testid="provider-detail-model-limits"
    >
      {modelLimitsText(limits, t)}
      {short === null ? null : ` · ${short}`}
    </div>
  );
}

/**
 * The detail drawer's 连通性测试 section: pick which of the provider's models to test (the proxy's
 * `POST /providers/:id/test {model}`; it defaults to the first one), run it, and read the outcome
 * in words (`ProviderTestResult`). A test that cannot start (no credential, a disabled provider)
 * says why next to the button instead of only in a tooltip.
 */
function ProviderTestPanel({
  provider,
  result,
  testing,
  busy,
  error,
  onTest,
}: {
  readonly provider: LlmProviderWire;
  readonly result: LlmProviderTestResultWire | null;
  readonly testing: boolean;
  readonly busy: boolean;
  readonly error: unknown;
  readonly onTest: (model: string) => void;
}) {
  const t = useT();
  const [model, setModel] = useState(result?.model ?? provider.models[0]?.id ?? '');
  const blocked = !provider.enabled
    ? t('供应商已停用，启用后才能测试。', 'The provider is disabled — enable it to test.')
    : !provider.credentialPresent
      ? t('还没有可用的密钥：先在下方设置。', 'No key yet — set one below first.')
      : provider.credentialInvalid
        ? t(
            '密钥含非法字符，测试一定失败：先在下方重新填写。',
            'The key has invalid characters, so the test would fail — re-enter it below first.',
          )
        : null;
  return (
    <div className="stack-s" data-testid="provider-test-panel">
      <div className="row-wrap">
        {provider.models.length > 1 ? (
          <Select
            aria-label={t('测试哪个模型', 'Model to test')}
            value={model}
            onChange={(event) => setModel(event.target.value)}
            disabled={busy}
            data-testid="provider-test-model"
          >
            {provider.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName ? `${m.displayName} (${m.id})` : m.id}
              </option>
            ))}
          </Select>
        ) : null}
        <Button
          variant="secondary"
          size="s"
          onClick={() => onTest(model)}
          loading={testing}
          disabled={busy || blocked !== null}
          data-testid="provider-detail-run-test"
        >
          {result ? t('重新测试', 'Test again') : t('测试', 'Test')}
        </Button>
        <StillNeeded reason={blocked} testId="provider-detail-test-blocked" />
      </div>
      {testing ? (
        <p className="text-small text-2" aria-live="polite">
          {t(
            '正在测试：一次补全 + 一次工具调用，通常几秒到二十几秒…',
            'Testing — one completion and one tool call, usually a few seconds…',
          )}
        </p>
      ) : null}
      {error ? <InlineError error={error} testId="provider-detail-test-error" /> : null}
      {result && !testing ? (
        <ProviderTestResult result={result} testId="provider-detail-test" />
      ) : !testing && !error ? (
        <p className="text-small text-3">{t('还没测试过。', 'Not tested yet.')}</p>
      ) : null}
    </div>
  );
}

/**
 * S8 W4-C (ui-audit PMo1 "缺基线的'工作区 × 模型矩阵'（现只在单个工作区抽屉里配）"): §5.9's own
 * page prototype for 模型与供应商 calls for a workspace × model matrix; today the only way to see
 * which models a workspace allows is opening that one workspace's own drawer
 * (`WorkspaceDetailPanel`'s `AllowedModelsChecklist`) — there was no page that showed every
 * workspace's choice at once. Read-only here (editing stays in that drawer, the one place
 * `set_allowed_models`'s validation against the workspace's own entry model is actually checked);
 * `layout="sticky"` pins the workspace name and lets one column per catalog model scroll
 * underneath, the same shape the providers table above already uses for "too many columns".
 *
 * `list_workspaces{status:'active', includeExpired:false}` — the same default (residue-hidden)
 * filter the workspaces page itself defaults to (ui-audit O3 "计数与列表同口径"): an accept-*
 * workspace's model allow-list is not interesting here. `list_platform_models` (not this page's
 * own llm-proxy-admin `providers` list) is the id space `workspace.allowedModels` is actually
 * written in (`<providerId>/<modelId>`, `ModelRow.id`) — using the admin list's own, differently
 * shaped ids here would silently never match.
 */
function WorkspaceModelMatrix({
  http,
  catalogKey,
  onAddProvider,
}: {
  readonly http: CapabilityCaller;
  /** Changes whenever a provider, its models or its switch change on this page (`catalogKey`):
   *  the catalog this matrix reads is regenerated from them, so it reloads (audit P1-3). */
  readonly catalogKey: string | null;
  readonly onAddProvider: () => void;
}) {
  const t = useT();
  const workspaces = useCapabilityList<PlatformWorkspaceWire>(http, 'list_workspaces', {
    status: 'active',
    includeExpired: false,
  });
  const models = useCapabilityList<ModelRow>(http, 'list_platform_models');
  const reloadModels = models.reload;
  // `null` until the providers list first loads: the first key is what the catalog was already
  // read from, so only a later change reloads it.
  const seenCatalogKey = useRef<string | null>(null);
  useEffect(() => {
    if (catalogKey === null) return;
    const seen = seenCatalogKey.current;
    seenCatalogKey.current = catalogKey;
    if (seen !== null && seen !== catalogKey) void reloadModels();
  }, [catalogKey, reloadModels]);

  const workspaceRows = workspaces.state.status === 'ready' ? workspaces.state.data.items : [];
  const modelRows = models.state.status === 'ready' ? models.state.data.items : [];

  const columns = useMemo<readonly DataTableColumn<PlatformWorkspaceWire>[]>(() => {
    const same = sameNameIds(
      workspaceRows,
      (row) => row.id,
      (row) => row.name,
    );
    const base: DataTableColumn<PlatformWorkspaceWire>[] = [
      {
        id: 'workspace',
        header: t('工作区', 'Workspace'),
        priority: 'primary',
        width: 200,
        cell: (workspace) => (
          <span className="flex min-w-0 whitespace-pre">
            <span className="truncate">{workspace.name}</span>
            <SameNameId id={workspace.id} same={same} />
          </span>
        ),
      },
      {
        id: 'allowed',
        header: t('允许', 'Allowed'),
        priority: 'high',
        width: 90,
        cell: (workspace) =>
          workspace.allowedModels.length === 0 ? (
            <span className="text-3 text-small">{t('全部', 'All')}</span>
          ) : (
            <span className="mono text-small">{workspace.allowedModels.length}</span>
          ),
      },
    ];
    for (const model of modelRows) {
      base.push({
        id: `model:${model.id}`,
        // Audit P0-2: a column whose provider fails says so in its header.
        header: (
          <>
            {model.id} <ModelHealthTag model={model} />
          </>
        ),
        headerClassName: 'mono',
        cell: (workspace) =>
          workspace.allowedModels.length === 0 || workspace.allowedModels.includes(model.id) ? (
            <Icon name="check" label={t('允许', 'Allowed')} />
          ) : (
            <span aria-hidden="true">—</span>
          ),
      });
    }
    return base;
  }, [modelRows, workspaceRows, t]);

  return (
    <DashboardCard
      title={t('每个工作区能用哪些模型', 'Which models each workspace may use')}
      padded={false}
      data-testid="workspace-model-matrix"
    >
      {workspaces.state.status === 'loading' || models.state.status === 'loading' ? (
        <SkeletonRows
          count={3}
          label={t('正在加载矩阵…', 'Loading the matrix')}
          testId="workspace-model-matrix-loading"
        />
      ) : workspaces.state.status === 'error' ? (
        <ErrorBanner
          error={workspaces.state.error}
          title={t('无法加载工作区列表', 'Could not load the workspace list')}
          onRetry={() => void workspaces.reload()}
          testId="workspace-model-matrix-error"
        />
      ) : models.state.status === 'error' ? (
        <ErrorBanner
          error={models.state.error}
          title={t('无法加载模型目录', 'Could not load the model catalog')}
          onRetry={() => void models.reload()}
          testId="workspace-model-matrix-models-error"
        />
      ) : workspaceRows.length === 0 ? (
        <EmptyState
          icon="grid"
          title={t('没有活跃的工作区', 'No active workspaces')}
          testId="workspace-model-matrix-empty"
        />
      ) : modelRows.length === 0 ? (
        <EmptyState
          icon="grid"
          title={t('还没有模型', 'No models yet')}
          body={t(
            '先添加一个模型供应商，它的模型会出现在这里，再按工作区勾选允许使用哪些。',
            'Add a model provider first; its models show up here, then pick which ones each workspace may use.',
          )}
          action={
            // The header's 「新增供应商」 is this page's primary (visual spec V7); this is the same
            // action repeated where the matrix would be.
            <Button
              variant="secondary"
              onClick={onAddProvider}
              data-testid="workspace-model-matrix-add-provider"
            >
              {t('添加供应商', 'Add a provider')}
            </Button>
          }
          testId="workspace-model-matrix-no-models"
        />
      ) : (
        <DataTable
          columns={columns}
          data={workspaceRows}
          getRowId={(workspace) => workspace.id}
          ariaLabel={t('每个工作区能用哪些模型', 'Which models each workspace may use')}
          layout="sticky"
          frame="none"
          testId="workspace-model-matrix-table"
          rowTestId={(workspace) => `workspace-model-matrix-row-${workspace.id}`}
        />
      )}
    </DashboardCard>
  );
}

/** What the workspace × model matrix's catalog is generated from: every provider's id, switch and
 *  model ids. A save, a removal or a switch on this page changes it. */
function catalogKey(providers: readonly LlmProviderWire[]): string {
  return providers
    .map((provider) =>
      [provider.id, provider.enabled ? '1' : '0', ...provider.models.map((model) => model.id)].join(
        ',',
      ),
    )
    .join('|');
}

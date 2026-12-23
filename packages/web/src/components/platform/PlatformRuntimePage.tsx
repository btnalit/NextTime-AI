import type {
  PiDriftWire,
  PlatformUpdatesWire,
  PlatformWorkspaceWire,
  ResidentContainerWire,
  RollEntryContainersResultWire,
  RuntimeImageWire,
  RuntimeInventoryWire,
} from '@nexttime/shared';
import { useMemo, useState } from 'react';
import { useCapability, useCapabilityList } from '../../hooks/useCapability.js';
import type { ResourceState } from '../../hooks/useResource.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { errorToast } from '../../lib/errors.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { containerStateLabel } from '../../lib/labels.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { piUpstreamStateText } from '../../lib/platform-updates.js';
import { Confirm } from '../kit/confirm.js';
import { DataTable, type DataTableColumn } from '../kit/data-table.js';
import { PageHeader } from '../kit/page-header.js';
import { RefChip as KitRefChip } from '../kit/ref-chip.js';
import { StillNeeded } from '../kit/still-needed.js';
import { Button } from '../ui/Button.js';
import { Card } from '../ui/Card.js';
import { EmptyState } from '../ui/EmptyState.js';
import { ErrorBanner } from '../ui/ErrorBanner.js';
import { Notice } from '../ui/Notice.js';
import { RefChip } from '../ui/RefChip.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StatusChip } from '../ui/StatusChip.js';
import { useToast } from '../ui/Toast.js';

export interface PlatformRuntimePageProps {
  readonly http: CapabilityCaller;
}

const ACTIVE_IMAGE_SOURCE_LABEL: Readonly<
  Record<RuntimeInventoryWire['activeImageSource'], { readonly zh: string; readonly en: string }>
> = {
  setting: { zh: '平台设置', en: 'platform setting' },
  env_default: { zh: 'supervisor 环境变量缺省', en: 'worker-supervisor env default' },
  unknown: { zh: '未知（供应商不可达）', en: 'unknown — worker-supervisor unreachable' },
};

/** Why an image built before this release's mount layout can't be used — the row hint, the
 *  disabled button's title and the active-image notice all say the same thing. */
const INCOMPATIBLE_IMAGE_REASON = {
  zh: '本版之前构建的镜像，和现在的挂载布局对不上，用它起不了容器',
  en: 'Built before this release’s mount layout — no container can start from it',
} as const;

/** A digest's own display form — `RuntimeImageWire.id` is always `sha256:<64 hex>` (this platform
 *  never pushes the image to a registry, so this *is* "the image digest" throughout §6.5 — see
 *  the kernel's own `RuntimeImageWireSchema` doc comment). Strips the algorithm prefix and keeps
 *  12 hex characters — enough to tell two builds of the same tag apart in a list; `CopyId` carries
 *  the exact value on hover/copy. */
function shortImageId(id: string): string {
  const stripped = id.startsWith('sha256:') ? id.slice('sha256:'.length) : id;
  return stripped.length > 12 ? `${stripped.slice(0, 12)}…` : stripped;
}

/**
 * components/platform/PlatformRuntimePage: 运行层 Runtime (`#/platform/runtime`, admin only —
 * design doc §6.5 / §6.7; docs/development-tasks.md §5d S7-E E1–E3). The console side of the
 * runtime layer the S7-E backend lane shipped (`application/platform/runtime.ts` — `runtime_
 * inventory` / `list_runtime_images` / `set_active_runtime_image` / `rollback_runtime_image` /
 * `roll_entry_containers` / `pi_drift`), all `scope:'platform'`.
 *
 * `runtime_inventory` alone carries everything but the drift panel: the active image (and *how*
 * it was resolved — a platform setting, worker-supervisor's own env default, or genuinely
 * unknown), the full image inventory, and the resident-container list with a live-derived
 * `needsRebuild` (E2's "待重建" — compared by resolved image id, never a tag, and never stored:
 * see that field's own wire comment). `pi_drift` is a second, independent read (E3) so a slow or
 * failing drift check never blocks the rest of the page.
 *
 * Neither mutation restarts anything: `set_active_runtime_image` only changes what the *next*
 * `spawn()` requests (E1) and `roll_entry_containers` only ever stops a container that is both
 * flagged `needsRebuild` and has no in-flight Turn per the kernel's own bookkeeping (E2 — "加速
 * 项，仅此而已"; a busy container always comes back `skipped_in_flight`, never forced). Both
 * confirms say this plainly rather than implying a restart is about to happen.
 *
 * S8 W1-A7 (audit RT2): both confirms are `kit/confirm` `medium` popovers anchored to their own
 * button (设为活动 per image row, 回滚 on the "活动镜像" card) — owned by `RuntimeBody` itself
 * rather than this page, since that is where the buttons render; this page only hands down the
 * two plain async mutations. Roll back is disabled with an explanation when the inventory has
 * fewer than two known images — the kernel's own settings history is not itself on the wire
 * (`RuntimeInventoryWire` carries no previous-value field), so "at least two images known" is the
 * honest, checkable proxy for "there is a different value to roll back to" this page can assert
 * without guessing.
 *
 * STATUS leftover 422: an image built before the whitelist start (`runtimeCompatible: false`)
 * cannot start any container under this release's worker-supervisor, and the kernel refuses to
 * make it active, roll back to it, or roll entry containers onto it (409
 * `runtime_image_incompatible`). Its row says so and its 设为活动 is disabled with the reason; an
 * active image that is itself incompatible gets a notice naming the image to switch to (or the
 * build command when there is none), and 现在重建 is disabled until then. `null` (an older
 * worker-supervisor that can't say) is shown as nothing — the kernel refuses nothing for it either.
 */
export function PlatformRuntimePage({ http }: PlatformRuntimePageProps) {
  const t = useT();
  const toast = useToast();
  const inventory = useCapability<RuntimeInventoryWire>(http, 'runtime_inventory');
  const drift = useCapability<PiDriftWire>(http, 'pi_drift');
  // S10 U1: a second, independent read — only the "上游最新 pi" row depends on it.
  const updates = useCapability<PlatformUpdatesWire>(http, 'platform_updates');
  const workspaces = useCapabilityList<PlatformWorkspaceWire>(http, 'list_workspaces');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [rolling, setRolling] = useState(false);

  const workspaceNames = useMemo(() => {
    const map = new Map<string, string>();
    if (workspaces.state.status === 'ready') {
      for (const ws of workspaces.state.data.items) map.set(ws.id, ws.name);
    }
    return map;
  }, [workspaces.state]);

  function toggleSelected(principalId: string): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(principalId)) next.delete(principalId);
      else next.add(principalId);
      return next;
    });
  }

  async function refreshAll(): Promise<void> {
    await Promise.all([inventory.reload(), drift.reload(), updates.reload()]);
  }

  async function activate(image: RuntimeImageWire): Promise<void> {
    // Review follow-up (PR #233): `activatableRef` — never `tags[0] ?? id` — is the one identifier
    // the kernel already confirmed both exists as a literal tag on this image *and* normalizes
    // (Docker's own implicit `:latest`) into worker-supervisor's allowlist. The button is disabled
    // whenever this is `null` (see below), so `activate` is never reachable in that state.
    if (!image.activatableRef) return;
    await http.call('set_active_runtime_image', { image: image.activatableRef });
    await refreshAll();
  }

  async function rollback(): Promise<void> {
    await http.call('rollback_runtime_image');
    await refreshAll();
  }

  async function rollEntryContainers(all = false): Promise<void> {
    setRolling(true);
    try {
      // `all` = the "pi 运行时" card's one-click upgrade: every idle resident container that is
      // not on the active image, whatever rows happen to be ticked in the table below.
      const params = !all && selected.size > 0 ? { principalIds: [...selected] } : {};
      const result = await http.call<RollEntryContainersResultWire>(
        'roll_entry_containers',
        params,
      );
      const busy = result.outcomes.filter((o) => o.action === 'skipped_in_flight').length;
      const upToDate = result.outcomes.filter((o) => o.action === 'skipped_up_to_date').length;
      toast.push({
        tone: 'ok',
        title: t(`已重建 ${result.stoppedCount} 个`, `Rebuilt ${result.stoppedCount}`),
        description: t(
          `跳过：忙碌 ${busy} 个（在各自下一轮对话开始时自动换用新镜像），已是最新 ${upToDate} 个。`,
          `Skipped: ${busy} busy (each switches to the new image at the start of its next turn), ${upToDate} up to date.`,
        ),
      });
      setSelected(new Set());
      void inventory.reload();
    } catch (error) {
      toast.push({
        tone: 'danger',
        title: t('重建失败', 'Rebuild failed'),
        ...errorToast(error, t),
      });
    } finally {
      setRolling(false);
    }
  }

  return (
    <div className="page" data-testid="platform-runtime-page">
      <PageHeader
        breadcrumb={breadcrumbFor('platformRuntime', t)}
        title={t('运行层', 'Runtime')}
        description={t(
          '跑的是哪个版本的 pi / 镜像 / 扩展，谁待重建，怎么升、怎么回滚。',
          'Which pi / image / extension version is running, what is out of date, and how to roll it forward or back.',
        )}
        actions={
          <Button
            variant="ghost"
            icon="refresh"
            onClick={() => void refreshAll()}
            loading={inventory.state.status === 'ready' && inventory.state.refreshing}
            data-testid="runtime-refresh"
          >
            {t('刷新', 'Refresh')}
          </Button>
        }
      />

      <Card title={t('pi 运行时', 'pi runtime')}>
        {drift.state.status === 'loading' ? (
          <SkeletonRows
            count={1}
            label={t('正在加载 pi 运行时…', 'Loading the pi runtime')}
            testId="pi-drift-loading"
          />
        ) : drift.state.status === 'error' ? (
          <ErrorBanner
            error={drift.state.error}
            title={t('无法加载 pi 运行时', 'Could not load the pi runtime')}
            onRetry={() => void drift.reload()}
            testId="pi-drift-error"
          />
        ) : (
          <PiRuntimeBody
            drift={drift.state.data}
            updates={updates.state}
            residents={
              inventory.state.status === 'ready' ? inventory.state.data.residentContainers : null
            }
            runtimeUnreachable={
              inventory.state.status === 'ready' &&
              inventory.state.data.activeImageSource === 'unknown'
            }
            upgrading={rolling}
            onUpgrade={() => rollEntryContainers(true)}
          />
        )}
      </Card>

      {inventory.state.status === 'loading' ? (
        <SkeletonRows
          count={4}
          label={t('正在加载运行时清单…', 'Loading runtime inventory')}
          testId="runtime-loading"
        />
      ) : inventory.state.status === 'error' ? (
        <ErrorBanner
          error={inventory.state.error}
          title={t('无法加载运行时清单', 'Could not load the runtime inventory')}
          onRetry={() => void inventory.reload()}
          testId="runtime-error"
        />
      ) : (
        <RuntimeBody
          data={inventory.state.data}
          workspaceNames={workspaceNames}
          selected={selected}
          onToggleSelected={toggleSelected}
          onActivate={activate}
          onRollback={rollback}
          onRollEntryContainers={() => void rollEntryContainers()}
          rolling={rolling}
        />
      )}
    </div>
  );
}

function RuntimeBody({
  data,
  workspaceNames,
  selected,
  onToggleSelected,
  onActivate,
  onRollback,
  onRollEntryContainers,
  rolling,
}: {
  readonly data: RuntimeInventoryWire;
  readonly workspaceNames: ReadonlyMap<string, string>;
  readonly selected: ReadonlySet<string>;
  readonly onToggleSelected: (principalId: string) => void;
  readonly onActivate: (image: RuntimeImageWire) => Promise<void>;
  readonly onRollback: () => Promise<void>;
  readonly onRollEntryContainers: () => void;
  readonly rolling: boolean;
}) {
  const t = useT();
  const needsRebuildCount = data.residentContainers.filter((c) => c.needsRebuild).length;
  // S8 W1-A7 (audit RT2): both confirms are anchored to their own button, so their open state is
  // owned here rather than by the page — `activatingImageId` keys which image row's popover (if
  // any) is open, since every row shares the same "设为活动" button and each needs its own.
  const [activatingImageId, setActivatingImageId] = useState<string | null>(null);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [rollOpen, setRollOpen] = useState(false);
  // Roll back needs at least two known images to have a genuinely different one to switch to —
  // see the module doc comment for why this client-side proxy, not a true "has history" field.
  const canRollBack = data.images.length >= 2;
  const activeIncompatible = data.activeImageInfo?.runtimeCompatible === false;
  // What to switch to when the active image can't run: the newest image that can, and that the
  // allowlist lets through.
  const replacement = activeIncompatible
    ? data.images
        .filter((image) => image.runtimeCompatible === true && image.allowed)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    : undefined;

  // S8 W1-A4 (audit S3): both tables below stay under the 768px overflow width (809px content),
  // so layout="card" (the default) applies. Defined here, inline, rather than a top-level
  // xColumns(...) factory: both close over props (`onActivate`/`data.activeImageInfo`,
  // `workspaceNames`/`selected`/`onToggleSelected`) already local to this component.
  const imageColumns: readonly DataTableColumn<RuntimeImageWire>[] = [
    {
      id: 'tags',
      header: t('标签', 'Tags'),
      priority: 'primary',
      cellClassName: 'mono text-small',
      cell: (image) => (
        <>
          {image.tags.join(', ') || '—'}
          {image.runtimeCompatible === false ? (
            <>
              {' '}
              <span className="chip chip-warn" data-testid="runtime-image-incompatible-chip">
                {t('不兼容', 'Incompatible')}
              </span>
            </>
          ) : null}
        </>
      ),
    },
    {
      id: 'id',
      header: t('镜像 ID', 'Image ID'),
      cell: (image) => (
        <span className="mono text-small" title={image.id}>
          {shortImageId(image.id)}
        </span>
      ),
    },
    {
      id: 'pi',
      header: 'pi',
      cellClassName: 'mono text-small',
      cell: (image) => image.piVersion ?? '—',
    },
    {
      id: 'platformExtension',
      header: 'platform-extension',
      cellClassName: 'mono text-small',
      cell: (image) => image.platformExtensionVersion ?? '—',
    },
    {
      id: 'builtFrom',
      header: t('构建来源', 'Built from'),
      cellClassName: 'mono text-small',
      cell: (image) => image.builtFrom ?? '—',
    },
    {
      id: 'created',
      header: t('创建', 'Created'),
      cellClassName: 'text-small',
      cell: (image) => (
        <time title={formatDateTime(image.createdAt)}>{formatRelative(image.createdAt, t)}</time>
      ),
    },
    {
      id: 'actions',
      header: t('操作', 'Actions'),
      priority: 'high',
      hideInCard: true,
      cell: (image) => {
        const active = image.id === data.activeImageInfo?.id;
        const incompatible = image.runtimeCompatible === false;
        if (active) {
          return (
            <span className="chip chip-ok" data-testid="runtime-image-active-chip">
              {t('当前', 'Active')}
            </span>
          );
        }
        return (
          <>
            <Confirm
              tier="medium"
              open={activatingImageId === image.id}
              onOpenChange={(open) => setActivatingImageId(open ? image.id : null)}
              anchor={
                <Button
                  variant="ghost"
                  size="s"
                  onClick={() => setActivatingImageId(image.id)}
                  disabled={!image.allowed || incompatible}
                  title={
                    incompatible
                      ? t(INCOMPATIBLE_IMAGE_REASON.zh, INCOMPATIBLE_IMAGE_REASON.en)
                      : image.allowed
                        ? undefined
                        : t('未在 WORKER_IMAGE_ALLOWLIST 中 ·', 'Not in WORKER_IMAGE_ALLOWLIST')
                  }
                  data-testid="runtime-image-activate"
                >
                  {t('设为活动', 'Set active')}
                </Button>
              }
              title={t('设为活动镜像', 'Set active image')}
              description={t(
                '已运行的入口容器不会立刻重启——它们在各自下一轮对话开始时按规格漂移自然换成新镜像，进行中的对话不受影响。',
                'Running entry containers are not restarted now — each picks up the new image only at the start of its own next turn (spec-drift rebuild); an in-flight turn is unaffected.',
              )}
              // Shows exactly what will be sent (review follow-up, PR #233) — `activatableRef` may
              // differ from `tags[0]` for a multi-tag image where only a later tag is allowlisted.
              target={image.activatableRef ?? image.tags[0] ?? image.id}
              confirmLabel={t('设为活动', 'Set active')}
              onConfirm={() => onActivate(image)}
              testId="runtime-activate-confirm"
            />
            {incompatible ? (
              <div className="text-3 text-small" data-testid="runtime-image-incompatible-hint">
                {t(INCOMPATIBLE_IMAGE_REASON.zh, INCOMPATIBLE_IMAGE_REASON.en)}
              </div>
            ) : !image.allowed ? (
              <div className="text-3 text-small" data-testid="runtime-image-not-allowed-hint">
                {t('未在 WORKER_IMAGE_ALLOWLIST 中 ·', 'Not in WORKER_IMAGE_ALLOWLIST')}
              </div>
            ) : null}
          </>
        );
      },
    },
  ];

  const residentColumns: readonly DataTableColumn<ResidentContainerWire>[] = [
    {
      id: 'select',
      header: <span className="visually-hidden">{t('选择', 'Select')}</span>,
      priority: 'high',
      cell: (resident) => (
        <input
          type="checkbox"
          checked={selected.has(resident.principalId)}
          onChange={() => onToggleSelected(resident.principalId)}
          disabled={!resident.needsRebuild}
          title={
            resident.needsRebuild
              ? t('选中以单独重建', 'Select to rebuild individually')
              : t('已是最新，无需选中', 'Already up to date')
          }
          data-testid="runtime-resident-select"
        />
      ),
    },
    {
      id: 'user',
      header: t('用户', 'User'),
      priority: 'primary',
      cell: (resident) => <RefChip kind="principal" id={resident.principalId} size="s" />,
    },
    {
      // S8 W5 (audit RT1): the wire already carried `running`/`status` (worker-supervisor's own
      // `ResidentInventoryEntry`) but the page never rendered them — every row, including one
      // that has already exited (e.g. an orphaned container from a purged workspace, leftover 77),
      // read as indistinguishable from a live one save for the unrelated "待重建" chip.
      id: 'containerState',
      header: t('容器', 'Container'),
      priority: 'high',
      cell: (resident) =>
        resident.running ? (
          <span className="chip chip-ok" data-testid="runtime-resident-running">
            {t('运行中', 'Running')}
          </span>
        ) : (
          // Legacy sweep (console batch, 2026-10-16): the tooltip names Docker's own state in words.
          <span
            className="chip chip-neutral"
            title={containerStateLabel(resident.status, t)}
            data-testid="runtime-resident-exited"
          >
            {t('已退出', 'Exited')}
          </span>
        ),
    },
    {
      id: 'status',
      header: t('重建', 'Rebuild'),
      priority: 'high',
      cell: (resident) =>
        resident.needsRebuild ? (
          <span className="chip chip-warn" data-testid="runtime-resident-needs-rebuild">
            {t('待重建', 'Needs rebuild')}
          </span>
        ) : (
          <span className="chip chip-ok">{t('已是最新', 'Up to date')}</span>
        ),
    },
    {
      id: 'workspace',
      header: t('工作区', 'Workspace'),
      cellClassName: 'text-small',
      // S8 W1-A6 (audit S10 "常驻容器列显示已清除工作区的 UUID"): `workspaceNames` only has rows
      // for a workspace `list_workspaces` still returns — a purged one is genuinely gone, so this
      // is the chip's own degrade state ("未知 / 已删除"), not a raw id text node. `list_workspaces`
      // is platform-scope; there is no per-workspace session here to self-resolve through
      // `resolve_refs`, hence a caller-supplied `name` (or none) rather than the `http` prop.
      cell: (resident) => (
        <KitRefChip
          kind="workspace"
          id={resident.workspaceId}
          name={workspaceNames.get(resident.workspaceId)}
          size="s"
        />
      ),
    },
    {
      id: 'image',
      header: t('镜像', 'Image'),
      cellClassName: 'mono text-small',
      cell: (resident) => resident.image ?? '—',
    },
    {
      id: 'started',
      header: t('启动', 'Started'),
      cellClassName: 'text-small',
      cell: (resident) => (
        <time title={formatDateTime(resident.startedAt)}>
          {formatRelative(resident.startedAt, t)}
        </time>
      ),
    },
    {
      id: 'idle',
      header: t('空闲', 'Idle'),
      cellClassName: 'text-small',
      cell: (resident) => (
        <time title={formatDateTime(resident.lastTouchedAt)}>
          {formatRelative(resident.lastTouchedAt, t)}
        </time>
      ),
    },
  ];

  return (
    <>
      {!data.activeImageInfo ? (
        // S8 W5 (audit L7): this used to live inside its own "活动镜像" card alongside a `<dl>`
        // that duplicated fields the 镜像清单 table below already shows for the same image (see
        // that card's own removal below) — this unresolved-state warning is the one piece of
        // information that table cannot show (there is no row for an image that was never found),
        // so it stays, just no longer wrapped in a now-gone card.
        <Notice tone="warn" testId="runtime-active-image-unresolved">
          {data.activeImage ? (
            <>
              {t(
                <>
                  活动镜像引用 <span className="mono">{data.activeImage}</span>（来源：
                  {ACTIVE_IMAGE_SOURCE_LABEL[data.activeImageSource].zh}
                  ）不在下面的镜像清单里——可能没打平台 label，或 worker-supervisor
                  不可达；此时下方“待重建”一律按“无法判断”显示为否，不猜测。
                </>,
                <>
                  The active image reference <span className="mono">{data.activeImage}</span>{' '}
                  (source: {ACTIVE_IMAGE_SOURCE_LABEL[data.activeImageSource].en}) is not in the
                  inventory below (missing platform labels, or worker-supervisor unreachable) —
                  every "needs rebuild" below reads false rather than guessing.
                </>,
              )}
            </>
          ) : (
            <>
              {t(
                '未设置活动镜像，且无法读到 worker-supervisor 自身的缺省镜像。',
                "No active image is set, and worker-supervisor's own default could not be read.",
              )}
            </>
          )}
        </Notice>
      ) : null}

      {activeIncompatible ? (
        <Notice tone="warn" testId="runtime-active-image-incompatible">
          {t(
            <>
              活动镜像 <span className="mono">{data.activeImage}</span>{' '}
              是本版之前构建的，和现在的挂载布局对不上：新的入口容器和任务都起不来。
              {replacement ? (
                <>
                  在下面的镜像清单把{' '}
                  <span className="mono">{replacement.activatableRef ?? replacement.tags[0]}</span>{' '}
                  设为活动。
                </>
              ) : (
                <>
                  清单里还没有本版构建的镜像：先在主机的项目目录运行{' '}
                  <span className="mono">sh scripts/build-images.sh worker-runtime</span>
                  ，再回来把它设为活动。
                </>
              )}
            </>,
            <>
              The active image <span className="mono">{data.activeImage}</span> was built before
              this release’s mount layout: no new entry container or task can start.{' '}
              {replacement ? (
                <>
                  Set{' '}
                  <span className="mono">{replacement.activatableRef ?? replacement.tags[0]}</span>{' '}
                  active in the image list below.
                </>
              ) : (
                <>
                  No image in the list is built from this release yet: run{' '}
                  <span className="mono">sh scripts/build-images.sh worker-runtime</span> in the
                  project directory on the host, then set it active here.
                </>
              )}
            </>,
          )}
        </Notice>
      ) : null}

      <Card
        title={t('镜像清单', 'Images')}
        padded={false}
        actions={
          // S8 W5 (audit L7): moved out of the removed "活动镜像" card — it was never a per-row
          // action, so it belongs at the table's own header, not inside any one row.
          <>
            {/* Audit P1-9: a disabled 回滚 says why — nothing the reader can fill in fixes it. */}
            <StillNeeded
              reason={
                canRollBack
                  ? null
                  : t('没有可回滚的上一个镜像', 'No previous image to roll back to')
              }
              testId="runtime-rollback-missing"
            />
            <Confirm
              tier="medium"
              open={rollbackOpen}
              onOpenChange={setRollbackOpen}
              anchor={
                <Button
                  variant="secondary"
                  size="s"
                  onClick={() => setRollbackOpen(true)}
                  disabled={!canRollBack}
                  title={
                    canRollBack
                      ? undefined
                      : t(
                          '只知道一个（或零个）镜像，没有可回滚到的不同值。',
                          'Only one (or zero) images are known — nothing different to roll back to.',
                        )
                  }
                  data-testid="runtime-rollback"
                >
                  {t('回滚到上一个镜像', 'Roll back')}
                </Button>
              }
              title={t('回滚到上一个镜像', 'Roll back to the previous image')}
              description={t(
                <>
                  改回设置历史里最近一个<em>不同</em>
                  的活动镜像值；再次点击会在最近两个不同值之间来回切换。已运行的入口容器同样只在各自下一轮对话时收敛，不会被强制重启。
                </>,
                <>
                  Switches to the most recent <em>different</em> value in the settings history;
                  calling it again toggles between the last two distinct values. Running entry
                  containers converge the same way — at their own next turn, never forced.
                </>,
              )}
              confirmLabel={t('回滚', 'Roll back')}
              onConfirm={onRollback}
              testId="runtime-rollback-confirm"
            />
          </>
        }
      >
        {data.images.length === 0 ? (
          <EmptyState
            icon="cpu"
            title={t('还没有带平台 label 的镜像', 'No labelled images yet')}
            body={t(
              '在主机的项目目录运行 sh scripts/build-images.sh worker-runtime，镜像会带上真实的版本标签。',
              'Run sh scripts/build-images.sh worker-runtime in the project directory on the host; the image gets real version labels.',
            )}
            testId="runtime-images-empty"
          />
        ) : (
          <DataTable
            columns={imageColumns}
            data={data.images}
            getRowId={(image) => image.id}
            ariaLabel="Runtime images"
            testId="runtime-images-table"
            rowTestId={(image) => `runtime-image-row-${image.id}`}
            // S8 W5 (audit L7): the active image's row is highlighted instead of being repeated
            // in a separate card — `aria-current` is the same "this is the current one" semantic
            // convention `ui/DataList`'s own `.data-row[aria-current="true"]` rule already uses.
            rowDataAttrs={(image): Readonly<Record<string, string>> =>
              image.id === data.activeImageInfo?.id ? { 'aria-current': 'true' } : {}
            }
          />
        )}
      </Card>

      <Card
        title={t('常驻容器', 'Resident containers')}
        actions={
          // Coverage-map gap G6: the one runtime write on this page without a confirm, and the
          // widest — with nothing selected it stops every idle resident entry container on the
          // platform that needs a rebuild. Same `medium` tier as its two siblings above.
          <>
            {/* Audit P1-9, as for 回滚 above: a disabled 现在重建 says why on the page, where a
                phone or a screen reader finds it, not only in a hover title. */}
            <StillNeeded
              reason={
                activeIncompatible
                  ? t(
                      '活动镜像起不了容器，先换一个活动镜像',
                      'The active image cannot start containers — switch it first',
                    )
                  : needsRebuildCount === 0
                    ? t('没有需要重建的入口容器', 'No entry container needs a rebuild')
                    : null
              }
              testId="runtime-roll-missing"
            />
            <Confirm
              tier="medium"
              open={rollOpen}
              onOpenChange={setRollOpen}
              anchor={
                <Button
                  variant="secondary"
                  size="s"
                  icon="refresh"
                  onClick={() => setRollOpen(true)}
                  loading={rolling}
                  disabled={needsRebuildCount === 0 || activeIncompatible}
                  title={
                    activeIncompatible
                      ? t(
                          '活动镜像起不了容器，先换一个活动镜像',
                          'The active image cannot start containers — switch it first',
                        )
                      : needsRebuildCount === 0
                        ? t('没有需要重建的入口容器', 'No entry container needs a rebuild')
                        : undefined
                  }
                  data-testid="runtime-roll-entry-containers"
                >
                  {selected.size > 0
                    ? t(
                        `现在重建选中的 (${selected.size})`,
                        `Rebuild selected now (${selected.size})`,
                      )
                    : t('现在重建空闲的', 'Rebuild idle now')}
                </Button>
              }
              title={
                selected.size > 0
                  ? t(
                      `重建选中的 ${selected.size} 个入口容器`,
                      `Rebuild ${selected.size} selected entry containers`,
                    )
                  : t(
                      `重建全平台 ${needsRebuildCount} 个需要重建的入口容器`,
                      `Rebuild ${needsRebuildCount} entry containers platform-wide`,
                    )
              }
              impact={[
                t(
                  '只停止空闲且镜像已过期的容器；正在跑一轮对话的会被跳过。',
                  'Only idle containers on an outdated image are stopped; one in the middle of a turn is skipped.',
                ),
                t(
                  '被停止的成员在下一轮对话时自动用活动镜像重建，首轮会慢几秒。',
                  "Each stopped member's container is recreated on the active image at their next turn, which is a few seconds slower.",
                ),
              ]}
              confirmLabel={t('重建', 'Rebuild')}
              onConfirm={onRollEntryContainers}
              testId="runtime-roll-confirm"
            />
          </>
        }
        padded={false}
      >
        {data.residentContainers.length === 0 ? (
          <EmptyState
            icon="cpu"
            title={t('没有常驻入口容器', 'No resident entry containers')}
            testId="runtime-residents-empty"
          />
        ) : (
          <DataTable
            columns={residentColumns}
            data={data.residentContainers}
            getRowId={(resident) => resident.containerId}
            ariaLabel="Resident containers"
            testId="runtime-residents-table"
            rowTestId={(resident) => `runtime-resident-row-${resident.principalId}`}
          />
        )}
      </Card>
    </>
  );
}

/** The 上游最新 pi row's value: the version (mono) and where it stands relative to this release —
 *  `platform_updates.piUpdate`, from the CI-produced release channel record. */
function UpstreamPi({ pi }: { readonly pi: PlatformUpdatesWire['piUpdate'] }) {
  const t = useT();
  return (
    <span className="stack-s">
      <span>
        <span className="mono" data-testid="pi-runtime-upstream-version">
          {pi.upstreamLatest ?? '—'}
        </span>{' '}
        <span className="text-2" data-testid="pi-runtime-upstream-state" data-state={pi.state}>
          {piUpstreamStateText(pi, t)}
        </span>
      </span>
      {pi.checkedAt !== null ? (
        <span className="text-3 text-small" data-testid="pi-runtime-upstream-checked">
          {t(`检查于 ${formatDateTime(pi.checkedAt)}`, `Checked ${formatDateTime(pi.checkedAt)}`)}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The "pi 运行时" card (2026-09-26, replaces the old "pi 版本漂移" card that only ever said
 * "unknown"): which pi this release expects (the kernel build's own `pi.version`), which pi the
 * active runtime image carries, and how many resident entry agents still run an older image — with
 * the one action that closes the gap. A pi version ships inside a release (it has to pass the
 * compatibility checks of docs/runbooks/pi-upgrade.md), so the console never fetches "the newest
 * pi" itself: its one click rolls the resident agents onto the image this release built. When that
 * image is not on the host yet, the card says exactly which command builds it.
 */
function PiRuntimeBody({
  drift,
  updates,
  residents,
  runtimeUnreachable,
  upgrading,
  onUpgrade,
}: {
  readonly drift: PiDriftWire;
  /** S10 U1 `platform_updates`: loading / failed shows "—" on the 上游最新 pi row only. */
  readonly updates: ResourceState<PlatformUpdatesWire>;
  readonly residents: readonly ResidentContainerWire[] | null;
  /** worker-supervisor could not report its images at all — then "build the image" would be the
   *  wrong advice; the card says it cannot read the runtime instead. */
  readonly runtimeUnreachable: boolean;
  readonly upgrading: boolean;
  readonly onUpgrade: () => Promise<void>;
}) {
  const t = useT();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const expected = drift.pinnedPiVersion;
  const activePi = drift.activeImagePiVersion;
  const stale = (residents ?? []).filter((resident) => resident.needsRebuild);
  const total = residents?.length ?? 0;
  const imageReady = drift.status === 'consistent';

  return (
    <div className="stack-m" data-testid="pi-drift-body">
      <dl className="definition-list">
        <dt>{t('状态', 'Status')}</dt>
        <dd>
          <StatusChip machine="piDrift" status={drift.status} size="s" testId="pi-drift-status" />
        </dd>
        <dt>{t('本版期望的 pi', 'pi this release expects')}</dt>
        <dd className="mono">{expected ?? t('未知', 'unknown')}</dd>
        <dt>{t('活动镜像里的 pi', 'pi in the active image')}</dt>
        <dd className="mono">
          {activePi === null || activePi === 'dev'
            ? t('没有版本标签', 'no version label')
            : activePi}
        </dd>
        <dt>{t('上游最新 pi', 'Latest upstream pi')}</dt>
        <dd data-testid="pi-runtime-upstream">
          {updates.status === 'ready' ? <UpstreamPi pi={updates.data.piUpdate} /> : '—'}
        </dd>
        <dt>platform-extension</dt>
        <dd className="mono">{drift.platformExtensionVersion ?? '—'}</dd>
        <dt>{t('常驻智能体', 'Resident agents')}</dt>
        <dd data-testid="pi-runtime-residents">
          {residents === null
            ? '—'
            : t(
                `${total} 个，其中 ${stale.length} 个还在旧镜像上`,
                `${total}, of which ${stale.length} still run an older image`,
              )}
        </dd>
      </dl>

      {expected === null ? (
        <Notice>
          {t(
            '这次内核构建没有带 pi 版本号——用 scripts/build-images.sh 重新构建后这里会显示本版期望的 pi。',
            'This kernel build carries no pi version — rebuild with scripts/build-images.sh and this card shows the pi this release expects.',
          )}
        </Notice>
      ) : runtimeUnreachable ? (
        <Notice tone="warn" testId="pi-runtime-unreachable">
          {t(
            '读不到 worker-supervisor 的镜像信息，暂时无法判断常驻智能体跑的是哪个 pi——先看「运行状态」页里 worker-supervisor 的健康。',
            'Could not read the images from worker-supervisor, so which pi the resident agents run is unknown for now — check worker-supervisor on the Status page first.',
          )}
        </Notice>
      ) : !imageReady ? (
        <Notice tone="warn" testId="pi-runtime-build-needed">
          <div className="stack-s">
            <strong>
              {t(
                `主机上的智能体运行时镜像还不是 pi ${expected} 版本`,
                `The agent runtime image on the host is not pi ${expected} yet`,
              )}
            </strong>
            <span>
              {t(
                '在主机的项目目录执行下面这条命令构建本版的运行时镜像（发版应用脚本已包含这一步），构建完成后回到这里刷新，再一键升级常驻智能体：',
                "Run this in the project directory on the host to build this release's runtime image (the release apply script already does), then refresh here and upgrade the resident agents in one click:",
              )}
            </span>
            <code className="mono" data-testid="pi-runtime-build-command">
              sh scripts/build-images.sh worker-runtime
            </code>
          </div>
        </Notice>
      ) : stale.length === 0 ? (
        <p className="text-2" data-testid="pi-runtime-up-to-date">
          {total === 0
            ? t(
                `运行时镜像已是 pi ${expected}；还没有常驻智能体。`,
                `The runtime image is pi ${expected}; no resident agents yet.`,
              )
            : t(
                `全部 ${total} 个常驻智能体都已在 pi ${expected} 上。`,
                `All ${total} resident agents run pi ${expected}.`,
              )}
        </p>
      ) : (
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="text-2">
            {t(
              `pi ${expected} 的镜像已就绪，${stale.length} 个常驻智能体还在旧镜像上。`,
              `The pi ${expected} image is ready; ${stale.length} resident agents still run an older image.`,
            )}
          </span>
          <Confirm
            tier="medium"
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            anchor={
              <Button
                variant="primary"
                onClick={() => setConfirmOpen(true)}
                loading={upgrading}
                data-testid="pi-runtime-upgrade"
              >
                {t(
                  `一键升级 ${stale.length} 个常驻智能体`,
                  `Upgrade ${stale.length} resident agents`,
                )}
              </Button>
            }
            title={t(
              `把 ${stale.length} 个常驻智能体升级到 pi ${expected} 版本`,
              `Upgrade ${stale.length} resident agents to pi ${expected}`,
            )}
            impact={[
              t(
                '空闲的立即停止，下一轮对话时用新镜像重建（会慢几秒）；对话历史与工作目录保留。',
                'Idle ones stop now and are recreated on the new image at their next turn (a few seconds slower); chat history and working directories are kept.',
              ),
              t(
                '正在跑一轮对话的不打断，在它下一轮开始时自动换新镜像。',
                'One in the middle of a turn is not interrupted; it switches at the start of its next turn.',
              ),
              t(
                '回退：在下方镜像清单把上一个镜像设为活动，再点一次这里。',
                'To go back: make the previous image active in the list below, then click here again.',
              ),
            ]}
            confirmLabel={t('升级', 'Upgrade')}
            onConfirm={onUpgrade}
            testId="pi-runtime-upgrade-confirm"
          />
        </div>
      )}

      {drift.status === 'unknown' || drift.status === 'drifted' ? (
        <details className="disclosure">
          <summary>{t('技术细节', 'Technical details')}</summary>
          <p className="text-3 text-small">{drift.detail}</p>
        </details>
      ) : null}
    </div>
  );
}

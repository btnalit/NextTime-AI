import type { GateInstanceWire, ServiceHealthWire } from '@nexttime/shared';
import { type Translate, useT } from '../../lib/i18n.js';
import { labelText, statusChipStyle } from '../../lib/status-tone.js';
import { StatusStrip } from '../kit/data-panel.js';

/** The order the strip reads in. `unknown` has a cell only while some service is in it. */
const ORDER = ['ok', 'degraded', 'down', 'unknown'] as const;

const GATE_PREFIX = 'gate:';

export function isGateService(service: string): boolean {
  return service.startsWith(GATE_PREFIX);
}

/** The gate a `gate:` row is about, by the name it shows. */
export function gateNameOf(service: string): string {
  return service.slice(GATE_PREFIX.length);
}

/** What `platform_status` calls this gate's row. */
export function gateServiceName(gate: Pick<GateInstanceWire, 'gateId' | 'displayName'>): string {
  return `${GATE_PREFIX}${gate.displayName || gate.gateId}`;
}

/** A cell names this many services; the rest are a number, and all are listed on 运行状态. */
const NAMED = 3;

/** `platform_status` lists a gate's process as `gate:<its name>`; the console says 「门 <name>」. */
export function serviceName(service: string, t: Translate): string {
  if (!isGateService(service)) return service;
  const name = gateNameOf(service);
  return t(`门 ${name}`, `Gate ${name}`);
}

/**
 * components/platform/ServiceHealth (console redesign batch 10b, design page 10 §04): how many
 * services are healthy, degraded and unavailable, as one strip — the same on 概览 and 运行状态, so
 * the two pages count alike. A cell that is not 健康 names its services; what each one said is in
 * the list on 运行状态.
 */
export function ServiceHealthStrip({
  health,
  testId,
}: {
  readonly health: readonly ServiceHealthWire[];
  readonly testId: string;
}) {
  const t = useT();
  const items = ORDER.flatMap((status) => {
    const services = health.filter((entry) => entry.status === status);
    if (status === 'unknown' && services.length === 0) return [];
    const style = statusChipStyle('serviceHealth', status);
    const names = services
      .slice(0, NAMED)
      .map((entry) => serviceName(entry.service, t))
      .join(t('、', ', '));
    const more = services.length - NAMED;
    return [
      {
        key: status,
        label: labelText(style, t),
        count: services.length,
        tone: style.tone,
        ...(status === 'ok' || services.length === 0
          ? {}
          : {
              sub:
                more > 0
                  ? t(`${names} 等 ${services.length} 个`, `${names} and ${more} more`)
                  : names,
            }),
      },
    ];
  });
  return (
    <div className="health-strip">
      <StatusStrip items={items} label={t('服务健康', 'Service health')} testId={testId} />
    </div>
  );
}

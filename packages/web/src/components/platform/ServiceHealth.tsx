import type { ServiceHealthWire } from '@nexttime/shared';
import { type Translate, useT } from '../../lib/i18n.js';
import { labelText, statusChipStyle } from '../../lib/status-tone.js';
import { StatusStrip } from '../kit/data-panel.js';

/** The order the strip reads in. `unknown` has a cell only while some service is in it. */
const ORDER = ['ok', 'degraded', 'down', 'unknown'] as const;

const GATE_PREFIX = 'gate:';

/** `platform_status` lists a gate's process as `gate:<its name>`; the console says 「门 <name>」. */
export function serviceName(service: string, t: Translate): string {
  if (!service.startsWith(GATE_PREFIX)) return service;
  const name = service.slice(GATE_PREFIX.length);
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
    return [
      {
        key: status,
        label: labelText(style, t),
        count: services.length,
        tone: style.tone,
        ...(status === 'ok' || services.length === 0
          ? {}
          : {
              sub: services.map((entry) => serviceName(entry.service, t)).join(t('、', ', ')),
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

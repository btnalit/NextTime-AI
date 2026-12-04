import { describe, expect, it } from 'vitest';
import { getCapability } from './capabilities.js';
import { NOTIFICATION_KIND_SUBJECT_TYPE, NOTIFICATION_KIND_VALUES } from './enums.js';
import { NotificationWireSchema } from './wire/notification.js';

/** One valid notification of each kind. */
const SAMPLES = {
  action_request_pending: { data: {} },
  action_request_decided: { data: { status: 'rejected' } },
  task_failed: { data: { failureCategory: 'limit_reached' } },
  goal_completed: { data: { outcome: 'achieved' } },
  goal_failed: { data: {} },
  goal_paused: { data: { pauseReason: 'requested', held: true } },
  budget_warning: { data: { budget: 'workspace_daily_cost', percent: 80 } },
} as const;

function sample(kind: keyof typeof SAMPLES) {
  return {
    id: 'n1',
    kind,
    subject: { type: NOTIFICATION_KIND_SUBJECT_TYPE[kind], id: 's1' },
    data: SAMPLES[kind].data,
    createdAt: '2026-12-04T00:00:00.000Z',
    readAt: null,
  };
}

describe('NotificationWireSchema (CB7)', () => {
  it('has one schema per kind, each on the subject type the kind maps to', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...NOTIFICATION_KIND_VALUES].sort());
    for (const kind of NOTIFICATION_KIND_VALUES) {
      expect(NotificationWireSchema.parse(sample(kind))).toEqual(sample(kind));
    }
  });

  it('refuses a subject of another type than its kind’s', () => {
    for (const kind of NOTIFICATION_KIND_VALUES) {
      const other = NOTIFICATION_KIND_SUBJECT_TYPE[kind] === 'task' ? 'goal_run' : 'task';
      const wrong = { ...sample(kind), subject: { type: other, id: 's1' } };
      expect(NotificationWireSchema.safeParse(wrong).success).toBe(false);
    }
  });

  // I-N3: nothing but closed values — a string field a producer added would be free text.
  it('refuses any data field its kind does not name', () => {
    for (const kind of NOTIFICATION_KIND_VALUES) {
      const extra = {
        ...sample(kind),
        data: { ...SAMPLES[kind].data, summary: 'restarted web-1' },
      };
      expect(NotificationWireSchema.safeParse(extra).success).toBe(false);
    }
  });
});

describe('mark_notifications_read params', () => {
  const schema = getCapability('mark_notifications_read')?.paramsSchema;

  it('takes exactly one of ids and throughId', () => {
    expect(schema?.safeParse({ ids: ['a'] }).success).toBe(true);
    expect(schema?.safeParse({ throughId: 'a' }).success).toBe(true);
    expect(schema?.safeParse({}).success).toBe(false);
    expect(schema?.safeParse({ ids: ['a'], throughId: 'a' }).success).toBe(false);
  });

  it('takes 1 to 200 ids', () => {
    expect(schema?.safeParse({ ids: [] }).success).toBe(false);
    expect(schema?.safeParse({ ids: Array.from({ length: 200 }, (_, i) => `n${i}`) }).success).toBe(
      true,
    );
    expect(schema?.safeParse({ ids: Array.from({ length: 201 }, (_, i) => `n${i}`) }).success).toBe(
      false,
    );
  });
});

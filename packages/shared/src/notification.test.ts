import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { getCapability } from './capabilities.js';
import { NOTIFICATION_KIND_SUBJECT_TYPE, NOTIFICATION_KIND_VALUES } from './enums.js';
import { NOTIFICATION_DATA_SCHEMAS, NotificationWireSchema } from './wire/notification.js';

/** One valid notification of each kind. */
const SAMPLES = {
  action_request_pending: { data: {} },
  action_request_decided: { data: { status: 'rejected' } },
  task_failed: { data: { failureCategory: 'limit_reached' } },
  goal_completed: { data: { outcome: 'achieved' } },
  goal_failed: { data: {} },
  goal_paused: { data: { pauseReason: 'requested', held: true } },
  budget_warning: { data: { budget: 'workspace_daily_cost', percent: 80 } },
  trigger_auto_paused: { data: { pauseReason: 'consecutive_failures' } },
  trigger_run_skipped: { data: { skipReason: 'overlap' } },
  trigger_run_failed: { data: { failure: 'plan_refused' } },
  goal_awaiting_confirmation: { data: {} },
  task_no_progress: { data: { reason: 'no_progress', requester: true } },
  step_approval_pending: { data: {} },
  step_approval_decided: { data: { status: 'expired' } },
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

  // I-NT3: nothing but closed values — a string field a producer added would be free text.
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

// I-NT3 by structure (#501 on CB7): the test above only catches a field the schema does not name.
// This one catches a field the schema names that can hold free text — a `z.string()` added to a
// kind's `data`, with a sample to match, would pass that one and fail here, whoever reviews it.
describe('NOTIFICATION_DATA_SCHEMAS', () => {
  /** A closed value: an enum, a literal, a number or a boolean, optional or nullable at most. */
  function closed(field: z.ZodType): boolean {
    if (field instanceof z.ZodOptional || field instanceof z.ZodNullable) {
      return closed(field.unwrap() as z.ZodType);
    }
    return (
      field instanceof z.ZodEnum ||
      field instanceof z.ZodLiteral ||
      field instanceof z.ZodNumber ||
      field instanceof z.ZodBoolean
    );
  }

  it('is each kind’s own data schema, and nothing else', () => {
    expect(Object.keys(NOTIFICATION_DATA_SCHEMAS).sort()).toEqual(
      [...NOTIFICATION_KIND_VALUES].sort(),
    );
    for (const kind of NOTIFICATION_KIND_VALUES) {
      expect(NOTIFICATION_DATA_SCHEMAS[kind].safeParse(SAMPLES[kind].data).success, kind).toBe(
        true,
      );
    }
  });

  it('holds every field of every kind to a closed value, and takes no other field', () => {
    for (const kind of NOTIFICATION_KIND_VALUES) {
      const schema = NOTIFICATION_DATA_SCHEMAS[kind];
      // `.strict()`: an unknown key is refused, not passed through or stripped.
      expect(schema.def.catchall, kind).toBeInstanceOf(z.ZodNever);
      for (const [name, field] of Object.entries(schema.shape)) {
        expect(closed(field as z.ZodType), `${kind}.${name}`).toBe(true);
      }
    }
  });

  it('refuses a free-text field however it is spelled', () => {
    expect(closed(z.string())).toBe(false);
    expect(closed(z.string().nullable())).toBe(false);
    expect(closed(z.unknown())).toBe(false);
    expect(closed(z.any())).toBe(false);
    expect(closed(z.record(z.string(), z.boolean()))).toBe(false);
    expect(closed(z.array(z.enum(['a'])))).toBe(false);
    expect(closed(z.enum(['a', 'b']).optional())).toBe(true);
  });
});

describe('task_no_progress (legacy 967 stage 3, W3-3c)', () => {
  it('names only the reasons that say a chain went round, and whether the reader asked for it', () => {
    const data = NOTIFICATION_DATA_SCHEMAS.task_no_progress;
    expect(data.safeParse({ reason: 'same_unfinished', requester: false }).success).toBe(true);
    for (const reason of ['continuations', 'authority', 'quota', 'concurrency']) {
      expect(data.safeParse({ reason, requester: true }).success, reason).toBe(false);
    }
    expect(data.safeParse({ reason: 'no_progress' }).success).toBe(false);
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

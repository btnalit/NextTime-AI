import { AgentRuntimeEventWireSchema } from '@nexttime/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import type { PoolLike } from '../../adapters/db/pool.js';
import type { AgentRuntimeEvent } from '../host-bridge/index.js';
import { createChatEventSink } from './event-sink.js';
import { _resetChatPushEventsForTests, subscribeToChatPushEvents } from './push.js';
import {
  type FieldPath,
  PROBE_START,
  probe,
  probesFor,
  textFields,
  withField,
} from './text-field-probes.js';
import {
  MESSAGE_TEXT_MAX_CHARS,
  TOOL_CALL_ARGS_PREVIEW_CHARS,
  TOOL_CALL_RESULT_PREVIEW_CHARS,
} from './tool-call-record.js';

/**
 * Legacy 1239: what the chat's runtime sends is read before any copy of it is made — every event
 * the wire schema has, every field of it that takes text, against everything the sink gives out: the
 * parameters of every statement, every push, every log line.
 */

afterEach(() => {
  _resetChatPushEventsForTests();
});

const CORRELATION = { workspaceId: 'ws1', chatId: 'chat1', turnId: 'turn1', principalId: 'p1' };

/** Fields the schema types as plain strings that are the platform's own: agent-host sends back the
 *  ids of the kernel's own `startTurn`, which it keeps per Turn — nothing of pi's output is in them. */
const PLATFORM_WRITTEN = new Set(Object.keys(CORRELATION));

/** One event of each kind, as the wire carries it. */
const EVENTS: Record<string, Record<string, unknown>> = {
  textDelta: { type: 'textDelta', delta: 'hello' },
  toolCallStarted: { type: 'toolCallStarted', toolCallId: 'tc1', name: 'bash', args: {} },
  toolCallEnded: {
    type: 'toolCallEnded',
    toolCallId: 'tc1',
    name: 'bash',
    result: 'ok',
    isError: false,
  },
  message: { type: 'message', role: 'assistant', content: { text: 'hello' } },
  turnEnded: { type: 'turnEnded', status: 'completed' },
};

const event = (fields: Record<string, unknown> | undefined): AgentRuntimeEvent =>
  ({ ...fields, ...CORRELATION }) as unknown as AgentRuntimeEvent;
const TURN_ENDED = event(EVENTS.turnEnded);

/** Everything the sink gives out for `events`; `down`: every row of `chat_messages` is refused. */
async function givenOut(events: readonly AgentRuntimeEvent[], down = false): Promise<string> {
  const out: unknown[] = [];
  const client = {
    async query(text: string, values: readonly unknown[] = []) {
      out.push(values);
      const sql = text.trim();
      if (sql.startsWith('insert into chat_messages')) {
        if (down) throw Object.assign(new Error('connection refused'), { code: '08006' });
        const content = values.find((value) => typeof value === 'string' && value.startsWith('{'));
        const row = {
          workspace_id: 'ws1',
          id: `msg-${out.length}`,
          chat_id: 'chat1',
          turn_id: 'turn1',
          role: sql.includes("'tool'") ? 'tool' : 'assistant',
          content: JSON.parse(String(content)),
          sequence: '1',
          created_at: new Date('2026-12-31T12:00:00Z'),
          source_outbox_id: null,
        };
        return { rows: [row], rowCount: 1 };
      }
      if (sql.startsWith('update activities')) {
        return { rows: [{ chat_id: 'chat1', status: 'completed' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  subscribeToChatPushEvents('chat1', (pushed) => out.push(pushed));
  const sink = createChatEventSink({
    pool: { connect: async () => client } as unknown as PoolLike,
    log: (line) => out.push(line),
  });
  for (const one of events) await sink.handle(one);
  return JSON.stringify(out);
}

const kinds = AgentRuntimeEventWireSchema.options.map((schema) => {
  const type = [...schema.shape.type.values][0] as string;
  return { type, schema: schema as unknown as ZodType };
});

/** How much of a payload the sink shows; an id and a name are read up to 256. */
const SHOWN: Record<string, number> = {
  args: TOOL_CALL_ARGS_PREVIEW_CHARS,
  result: TOOL_CALL_RESULT_PREVIEW_CHARS,
  content: MESSAGE_TEXT_MAX_CHARS,
};

const cases = kinds.flatMap(({ type, schema }) =>
  textFields(schema)
    .filter(({ path }) => !PLATFORM_WRITTEN.has(String(path[0])))
    .flatMap(({ path, takes }) =>
      probesFor(takes, probe(), SHOWN[String(path[0])]).map(
        ([name, given]): [string, string, FieldPath, unknown] => [
          `${type}.${path.join('.')}, ${name}`,
          type,
          path,
          given,
        ],
      ),
    ),
);

describe('legacy 1239 — every field of every runtime event, in turn', () => {
  it('has an event of every kind the wire schema has, each as the schema takes it', () => {
    expect(Object.keys(EVENTS).sort()).toEqual(kinds.map(({ type }) => type).sort());
    for (const { type, schema } of kinds) {
      expect(schema.safeParse(event(EVENTS[type])).success).toBe(true);
    }
  });

  it.each(cases)('%s', async (_title, type, path, given) => {
    const probed = withField(event(EVENTS[type]), path, given) as AgentRuntimeEvent;
    expect(AgentRuntimeEventWireSchema.safeParse(probed).success).toBe(true);
    // Ended by its own end, by the Turn's, and with a start the sink saw.
    const runs = [[probed, TURN_ENDED]];
    if (type === 'toolCallStarted') {
      runs.push([probed, event({ ...EVENTS.toolCallEnded, toolCallId: toolCallIdOf(probed) })]);
    }
    if (type === 'toolCallEnded') {
      runs.push([event({ ...EVENTS.toolCallStarted, toolCallId: toolCallIdOf(probed) }), probed]);
    }
    for (const [index, run] of runs.entries()) {
      const out = await givenOut(run);
      expect(out).not.toContain(PROBE_START);
      // The field is given out, with what stands for the value or the text before it: this is no
      // run that shows nothing. (A call whose start was seen keeps the start's name.)
      if (index === 0) expect(out).toMatch(/\[redacted\]|redacted-[0-9a-f]{12}|a{200}/);
      expect(await givenOut(run, true)).not.toContain(PROBE_START);
    }
  });
});

function toolCallIdOf(from: AgentRuntimeEvent): string {
  return (from as unknown as { toolCallId: string }).toolCallId;
}

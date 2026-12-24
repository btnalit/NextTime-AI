import { describe, expect, it, vi } from 'vitest';
import { OutboxDeliveryError } from '../outbox/index.js';
import type { AgentRuntime, StartTurnInput } from './agent-runtime.js';
import {
  EntryContainerRollingError,
  type IsEntryContainerRolling,
  type IsTurnRunning,
  type ResolveTurnPrompt,
  type TurnStartedSource,
  logOutboxError,
  registerTurnStartedConsumer,
  withTurnIdMarker,
  withoutTurnIdMarker,
} from './turn-started-consumer.js';

/**
 * Unit tests (no IO) for registerTurnStartedConsumer — docs/development-tasks.md S1.4 deliverable
 * 5: "prefixing the prompt with the `<!--nexttime:turn_id=<id>-->` marker the extension expects";
 * "consumers idempotent (dedupe on the outbox row id)". Lane-1 P2 fix: the event now carries a
 * `chatMessageId` reference, resolved to text via a `resolvePrompt` fake here (the real resolver,
 * a `chat_messages` read, is exercised by packages/kernel/src/index.ts's own wiring instead).
 */

type Consumer = Parameters<TurnStartedSource['subscribe']>[1];

function createFakeDispatcher(): TurnStartedSource & {
  emit: (outboxId: string, event: Parameters<Consumer>[0]) => Promise<void>;
} {
  let registered: Consumer | undefined;
  return {
    subscribe: (_eventType, consumer) => {
      registered = consumer;
      return () => {
        registered = undefined;
      };
    },
    emit: async (outboxId, event) => {
      await registered?.(event, { outboxId, workspaceId: event.workspaceId });
    },
  };
}

function fakeRuntime(): { runtime: AgentRuntime; started: StartTurnInput[] } {
  const started: StartTurnInput[] = [];
  return {
    runtime: {
      startTurn: vi.fn(async (input: StartTurnInput) => {
        started.push(input);
      }),
      stopTurn: vi.fn(async () => {}),
    },
    started,
  };
}

const PROMPT_TEXT = 'hi there';

/** A `resolvePrompt` fake that always returns `PROMPT_TEXT` and no image, regardless of the event
 *  given. */
const resolvePrompt: ResolveTurnPrompt = async () => ({ text: PROMPT_TEXT, images: [] });

/** An `isTurnRunning` fake for a Turn that is still running. */
const running: IsTurnRunning = async () => true;

/** An `isEntryContainerRolling` fake for a person whose entry container no roll is stopping. */
const notRolling: IsEntryContainerRolling = async () => false;

const EVENT = {
  type: 'TurnStarted' as const,
  workspaceId: 'ws1',
  chatId: 'chat1',
  turnId: 'turn1',
  principalId: 'p1',
  chatMessageId: 'msg1',
};

describe('registerTurnStartedConsumer', () => {
  it('calls startTurn with the resolved prompt prefixed by the turn_id marker', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    registerTurnStartedConsumer(dispatcher, runtime, resolvePrompt, running, notRolling);

    await dispatcher.emit('outbox-1', EVENT);

    expect(started).toHaveLength(1);
    expect(started[0]).toEqual({
      workspaceId: EVENT.workspaceId,
      chatId: EVENT.chatId,
      turnId: EVENT.turnId,
      principalId: EVENT.principalId,
      prompt: `<!--nexttime:turn_id=${EVENT.turnId}-->\n${PROMPT_TEXT}`,
    });
  });

  it('hands the images the message gives the model to startTurn beside the marked text (C-005 AT3)', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    const images = [
      { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' as const },
    ];
    registerTurnStartedConsumer(
      dispatcher,
      runtime,
      async () => ({ text: PROMPT_TEXT, images }),
      running,
      notRolling,
    );

    await dispatcher.emit('outbox-1', EVENT);

    expect(started[0]).toEqual({
      workspaceId: EVENT.workspaceId,
      chatId: EVENT.chatId,
      turnId: EVENT.turnId,
      principalId: EVENT.principalId,
      prompt: `<!--nexttime:turn_id=${EVENT.turnId}-->\n${PROMPT_TEXT}`,
      images,
    });
  });

  it('says which start of the Turn it is, when the event does (legacy 1180)', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    registerTurnStartedConsumer(dispatcher, runtime, resolvePrompt, running, notRolling);

    await dispatcher.emit('outbox-1', { ...EVENT, startAttempt: 2 });

    expect(started[0]).toMatchObject({ turnId: EVENT.turnId, startAttempt: 2 });
  });

  it('passes the event to resolvePrompt so a real resolver can look up its chatMessageId', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    const resolve = vi.fn(async (event: Parameters<ResolveTurnPrompt>[0]) => ({
      text: event.chatMessageId === EVENT.chatMessageId ? PROMPT_TEXT : 'wrong message',
      images: [],
    }));
    registerTurnStartedConsumer(dispatcher, runtime, resolve, running, notRolling);

    await dispatcher.emit('outbox-1', EVENT);

    expect(resolve).toHaveBeenCalledWith(EVENT);
    expect(started[0]?.prompt).toContain(PROMPT_TEXT);
  });

  it('dedupes redelivery of the same outbox row id — startTurn is called exactly once', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    registerTurnStartedConsumer(dispatcher, runtime, resolvePrompt, running, notRolling);

    await dispatcher.emit('outbox-1', EVENT);
    await dispatcher.emit('outbox-1', EVENT); // simulated redelivery of the identical row

    expect(started).toHaveLength(1);
  });

  it('a different outbox row id for a different Turn is not deduped', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    registerTurnStartedConsumer(dispatcher, runtime, resolvePrompt, running, notRolling);

    await dispatcher.emit('outbox-1', EVENT);
    await dispatcher.emit('outbox-2', { ...EVENT, turnId: 'turn2' });

    expect(started).toHaveLength(2);
  });

  it('unsubscribing stops further delivery to the runtime', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    const unsubscribe = registerTurnStartedConsumer(
      dispatcher,
      runtime,
      resolvePrompt,
      running,
      notRolling,
    );
    unsubscribe();

    await dispatcher.emit('outbox-1', EVENT);

    expect(started).toHaveLength(0);
  });

  it('lane-4 P1 fix: a throw is not deduped — redelivery of the same outbox row id retries it', async () => {
    const dispatcher = createFakeDispatcher();
    const started: StartTurnInput[] = [];
    let failNext = true;
    const runtime: AgentRuntime = {
      startTurn: vi.fn(async (input: StartTurnInput) => {
        if (failNext) {
          failNext = false;
          throw new Error('boom');
        }
        started.push(input);
      }),
      stopTurn: vi.fn(async () => true),
    };
    registerTurnStartedConsumer(dispatcher, runtime, resolvePrompt, running, notRolling);

    // First delivery throws — the outboxId must not have been marked "seen" as a result (the
    // previous shape of this function added it *before* calling startTurn, which would have
    // silently swallowed every later redelivery of this exact row).
    await expect(dispatcher.emit('outbox-1', EVENT)).rejects.toThrow('boom');
    expect(started).toHaveLength(0);

    // Redelivery of the identical outbox row (dispatcher retry after its own transaction rolled
    // back) must actually retry the call, not be dropped by the dedupe Set.
    await dispatcher.emit('outbox-1', EVENT);
    expect(started).toHaveLength(1);

    // A *further* redelivery of the same row, now that it succeeded, is still deduped exactly
    // once (the Set was correctly populated after the successful attempt).
    await dispatcher.emit('outbox-1', EVENT);
    expect(started).toHaveLength(1);
  });

  it('a resolvePrompt rejection is not deduped either — same retry semantics as a startTurn throw', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    let failNext = true;
    const flakyResolve: ResolveTurnPrompt = async () => {
      if (failNext) {
        failNext = false;
        throw new Error('db down');
      }
      return { text: PROMPT_TEXT, images: [] };
    };
    registerTurnStartedConsumer(dispatcher, runtime, flakyResolve, running, notRolling);

    await expect(dispatcher.emit('outbox-1', EVENT)).rejects.toThrow('db down');
    expect(started).toHaveLength(0);

    await dispatcher.emit('outbox-1', EVENT);
    expect(started).toHaveLength(1);
  });

  it('R-55: a TurnStarted whose Turn already ended (Stop before delivery, or replayed after recovery) starts nothing', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    const isTurnRunning = vi.fn<IsTurnRunning>(async () => false);
    const resolve = vi.fn(resolvePrompt);
    registerTurnStartedConsumer(dispatcher, runtime, resolve, isTurnRunning, notRolling);

    await dispatcher.emit('outbox-1', EVENT);

    expect(isTurnRunning).toHaveBeenCalledWith(EVENT);
    expect(resolve).not.toHaveBeenCalled();
    expect(runtime.startTurn).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);

    // Acknowledged, not retried: the same row again does not even re-check.
    await dispatcher.emit('outbox-1', EVENT);
    expect(isTurnRunning).toHaveBeenCalledTimes(1);
  });

  it('R-55: an isTurnRunning rejection is not deduped — redelivery retries the check', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    let failNext = true;
    const flakyCheck: IsTurnRunning = async () => {
      if (failNext) {
        failNext = false;
        throw new Error('db down');
      }
      return true;
    };
    registerTurnStartedConsumer(dispatcher, runtime, resolvePrompt, flakyCheck, notRolling);

    await expect(dispatcher.emit('outbox-1', EVENT)).rejects.toThrow('db down');
    expect(started).toHaveLength(0);

    await dispatcher.emit('outbox-1', EVENT);
    expect(started).toHaveLength(1);
  });
});

describe('legacy 1074 site 14: an entry Turn waits while its container is being stopped', () => {
  it('defers a running entry Turn while a roll holds the lock: throws, starts nothing, not deduped', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    let rolling = true;
    const isEntryContainerRolling = vi.fn<IsEntryContainerRolling>(async () => rolling);
    const resolve = vi.fn(resolvePrompt);
    registerTurnStartedConsumer(dispatcher, runtime, resolve, running, isEntryContainerRolling);

    await expect(dispatcher.emit('outbox-1', EVENT)).rejects.toBeInstanceOf(
      EntryContainerRollingError,
    );
    expect(isEntryContainerRolling).toHaveBeenCalledWith(EVENT);
    expect(resolve).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);

    // The outbox retries the row; once the stop is over it starts.
    rolling = false;
    await dispatcher.emit('outbox-1', EVENT);
    expect(started).toHaveLength(1);
  });

  it('drops a Turn that ended while it was deferred without asking about the lock (R-55 first)', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    const isEntryContainerRolling = vi.fn<IsEntryContainerRolling>(async () => true);
    registerTurnStartedConsumer(
      dispatcher,
      runtime,
      resolvePrompt,
      async () => false,
      isEntryContainerRolling,
    );

    await dispatcher.emit('outbox-1', EVENT);
    expect(isEntryContainerRolling).not.toHaveBeenCalled();
    expect(started).toHaveLength(0);
  });

  it('never asks about the lock for an admin agent Turn, which runs in the admin container', async () => {
    const dispatcher = createFakeDispatcher();
    const { runtime, started } = fakeRuntime();
    const isEntryContainerRolling = vi.fn<IsEntryContainerRolling>(async () => true);
    registerTurnStartedConsumer(
      dispatcher,
      runtime,
      resolvePrompt,
      running,
      isEntryContainerRolling,
    );

    await dispatcher.emit('outbox-1', { ...EVENT, agentKind: 'admin_agent', sessionId: 's1' });
    expect(isEntryContainerRolling).not.toHaveBeenCalled();
    expect(started).toHaveLength(1);
  });
});

describe('logOutboxError (legacy 1074 site 14)', () => {
  const row = { outboxId: '7', workspaceId: 'ws1', eventType: 'TurnStarted' };

  function fakeLog() {
    return { info: vi.fn<(error: unknown) => void>(), error: vi.fn<(error: unknown) => void>() };
  }

  it('logs a TurnStarted deferred for a roll at info', () => {
    const log = fakeLog();
    const error = new OutboxDeliveryError(
      { ...row, attempts: 3 },
      10,
      new EntryContainerRollingError(EVENT),
    );
    logOutboxError(log, error);
    expect(log.info).toHaveBeenCalledWith(error);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('logs the deferral that dead-letters the row at error', () => {
    const log = fakeLog();
    const error = new OutboxDeliveryError(
      { ...row, attempts: 10 },
      10,
      new EntryContainerRollingError(EVENT),
    );
    logOutboxError(log, error);
    expect(log.error).toHaveBeenCalledWith(error);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('logs every other delivery failure at error', () => {
    for (const error of [
      new OutboxDeliveryError({ ...row, attempts: 1 }, 10, new Error('db down')),
      new Error('poll failed'),
      new EntryContainerRollingError(EVENT),
    ]) {
      const log = fakeLog();
      logOutboxError(log, error);
      expect(log.error).toHaveBeenCalledWith(error);
      expect(log.info).not.toHaveBeenCalled();
    }
  });
});

describe('withoutTurnIdMarker (C-006 TR3c, journey ⑳)', () => {
  it('gives back what the person wrote from the prompt the runtime is handed', () => {
    const turnId = '6f1c2a40-0d4e-4b8a-9c1e-2f3a4b5c6d7e';
    for (const text of ['hello', '', 'line one\nline two', '<!--nexttime:turn_id=x-->\nquoted']) {
      expect(withoutTurnIdMarker(withTurnIdMarker(turnId, text)), text).toBe(text);
    }
  });

  it('takes off only a marker at the very start, as the entry extension does', () => {
    expect(withoutTurnIdMarker('hello')).toBe('hello');
    expect(withoutTurnIdMarker('<!--nexttime:turn_id=t1-->hello')).toBe('hello');
    expect(withoutTurnIdMarker('see <!--nexttime:turn_id=t1-->\nhello')).toBe(
      'see <!--nexttime:turn_id=t1-->\nhello',
    );
  });
});

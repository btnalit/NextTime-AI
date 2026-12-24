import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';

/**
 * Test support for the modes' contract tests (a minimal `ExtensionAPI` stub, no Agent loop): how pi
 * runs several handlers of one event, and a conversation that keeps what they add to it.
 * `append-only.sdk.test.ts` covers the same through the real SDK.
 */

// biome-ignore lint/suspicious/noExplicitAny: event/handler shapes vary per pi.on() overload.
export type Handler = (...args: any[]) => any;

/**
 * `pi.on` for a stub: `handlers.get(event)` runs every handler registered for `event` in order, the
 * way pi does — `context` handlers each get the messages the one before returned, `turn_end`
 * handlers the entries (`dist/core/extensions/runner.js`); of any other event the last result
 * counts.
 */
export function addHandler(handlers: Map<string, Handler>, event: string, handler: Handler): void {
  const before = handlers.get(event);
  if (before === undefined) {
    handlers.set(event, handler);
    return;
  }
  handlers.set(event, (first: Record<string, unknown>, ctx: unknown) => {
    const then = (earlier: Record<string, unknown> | undefined) => {
      const later = handler({ ...first, ...earlier }, ctx);
      return later instanceof Promise
        ? later.then((result) => result ?? earlier)
        : (later ?? earlier);
    };
    const earlier = before(first, ctx);
    return earlier instanceof Promise ? earlier.then(then) : then(earlier);
  });
}

export interface FakeMessage {
  readonly role: string;
  readonly content: unknown;
  readonly timestamp?: number;
  readonly customType?: string;
  readonly details?: unknown;
}

interface Entry {
  readonly type: string;
  readonly customType?: string;
  readonly message?: FakeMessage;
  readonly content?: unknown;
  readonly details?: unknown;
  readonly data?: unknown;
}

export class FakeSession {
  private entries: Entry[] = [];
  private readonly handlers: Map<string, Handler>;

  constructor(handlers: Map<string, Handler>) {
    this.handlers = handlers;
  }

  add(...messages: FakeMessage[]): void {
    for (const message of messages) this.entries.push({ type: 'message', message });
  }

  /** `pi.appendEntry`: an entry of the file that is no part of the conversation. */
  appendEntry(customType: string, data?: unknown): void {
    this.entries.push({ type: 'custom', customType, data });
  }

  /** Everything said so far is summarized: the entries stay in the file, not in the conversation. */
  compact(): void {
    this.entries.push({ type: 'compaction' });
  }

  /** The conversation as the next request carries it, once the `context` handlers have run. */
  async request(): Promise<FakeMessage[]> {
    const messages = structuredClone(this.messages());
    const result = await this.handlers.get('context')?.({ messages }, this.ctx());
    return result?.messages ?? messages;
  }

  /** The conversation as the session holds it. */
  messages(): FakeMessage[] {
    const from = this.entries.map(({ type }) => type).lastIndexOf('compaction');
    return this.entries.slice(from + 1).flatMap((entry) => {
      if (entry.type === 'message' && entry.message) return [entry.message];
      if (entry.type !== 'custom_message') return [];
      const { customType, content, details } = entry;
      return [{ role: 'custom', customType, content, details }];
    });
  }

  ctx(more: Record<string, unknown> = {}): ExtensionToolContext {
    return {
      hasUI: false,
      sessionManager: {
        getBranch: () => this.entries,
        getSessionFile: () => undefined,
        buildSessionProjection: () => ({ messages: structuredClone(this.messages()) }),
      },
      ...more,
    } as unknown as ExtensionToolContext;
  }

  /** A run starts with `prompt`; returns what the extension wrote after it. */
  async start(prompt: FakeMessage): Promise<FakeMessage | undefined> {
    const result = await this.handlers.get('before_agent_start')?.({}, this.ctx());
    this.add(prompt);
    if (result?.message) this.entries.push({ type: 'custom_message', ...result.message });
    return result?.message;
  }

  /** The model called a tool and its result is in; returns what the extension wrote after it. */
  async toolTurn(
    messages: readonly FakeMessage[],
    outcome: 'completed' | 'error' = 'completed',
  ): Promise<FakeMessage[]> {
    this.add(...messages);
    const result = await this.handlers.get('turn_end')?.(
      {
        outcome,
        toolResults: messages.filter(({ role }) => role === 'toolResult'),
        entries: [],
        context: { contextMessages: structuredClone(this.messages()) },
      },
      this.ctx(),
    );
    const written = (result?.entries ?? []) as Entry[];
    this.entries.push(...written);
    return written as unknown as FakeMessage[];
  }
}

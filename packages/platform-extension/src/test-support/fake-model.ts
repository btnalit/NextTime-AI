import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

/**
 * In-process fake model provider for the three APIs llm-proxy serves: records each request body
 * exactly as pi-ai built and sent it, and answers with a scripted, well-formed stream — one
 * reasoning block, then one text or one tool call, the way a reasoning model answers. Lets a test
 * assert what consecutive provider requests repeat without a network or a key.
 *
 * With `checksHistory` it also does what the strictest models do (legacy 1191): every reasoning
 * block it writes is tied to the conversation it was written in — the system prompt, the tools and
 * everything before it — and a request that carries one after something else is refused with a 400.
 * Reasoning may be left out from the start of the conversation on, not from its middle. Only for
 * `anthropic-messages`, whose reasoning blocks pi sends back signed. `openai-responses` always
 * refuses an item that is sent back by its id without the reasoning it came with, and
 * `openai-completions` a request with tools in which an earlier answer has no `reasoning_content`.
 *
 * With `contextWindow` (one for all models, or by model id) it counts a request's tokens itself, one
 * per four ASCII characters and one per any other, reports them as the call's input and refuses a
 * request that is longer.
 */

export type ModelApi = 'anthropic-messages' | 'openai-completions' | 'openai-responses';

type Answer = (
  | { readonly text: string }
  | { readonly toolUse: { readonly name: string; readonly input: Record<string, unknown> } }
) & {
  /** Input tokens the call reports; 10 unless set. */
  readonly inputTokens?: number;
};

/** What a call is answered with; `error` is a 400 with that message. */
export type FakeModelReply = Answer | { readonly error: string };

/** What a call without tools is answered with: pi's compaction asking for a summary. It takes no
 *  scripted reply. */
export const FAKE_SUMMARY = 'SUMMARY OF THE CONVERSATION';

/** The provider's own words, as far as they are documented to stay the same. */
export const FOREIGN_REASONING_ERROR =
  'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block.';

type Json = Record<string, unknown>;

export function isSummaryRequest(body: Json): boolean {
  return !Array.isArray(body.tools) || body.tools.length === 0;
}

export interface FakeModel {
  readonly url: string;
  /** Every request body, parsed, in arrival order, the refused ones included. */
  readonly requests: Json[];
  /** Per request, whether it was refused for its history. */
  readonly refused: boolean[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendError(res: ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

function serialize(value: unknown): string {
  return JSON.stringify(value, (key, inner) => (key === 'cache_control' ? undefined : inner));
}

/** `body` as the provider reads it, in the order it is matched against earlier requests: tools,
 *  system prompt, then the conversation item by item. Cache markers are not part of what is
 *  matched, a plain string is one text block, and pi-ai's empty `system` messages (they only carry
 *  the effort) hold nothing. */
export function promptParts(body: Json): string[] {
  const conversation = (body.messages ?? body.input) as Json[];
  const parts: unknown[] = [{ tools: body.tools }, { system: body.system ?? body.instructions }];
  for (const message of conversation) {
    if (typeof message.content === 'string') {
      parts.push({ ...message, content: [{ type: 'text', text: message.content }] });
    } else if (
      message.role !== 'system' ||
      !Array.isArray(message.content) ||
      message.content.length > 0
    ) {
      parts.push(message);
    }
  }
  return parts.map(serialize);
}

interface Written {
  /** Everything before the block but the earlier reasoning, block by block: a request may send the
   *  same blocks as one message or as two. */
  readonly after: string;
  /** The signatures of the earlier reasoning. */
  readonly reasoning: readonly unknown[];
}

function writtenAfter(body: Json, messageIndex: number, blockIndex: number): Written {
  const blocks = [serialize({ tools: body.tools, system: body.system })];
  const reasoning: unknown[] = [];
  for (const [index, { role, content }] of (body.messages as Json[]).entries()) {
    if (index > messageIndex) break;
    const all = Array.isArray(content) ? (content as Json[]) : [{ type: 'text', text: content }];
    for (const block of index === messageIndex ? all.slice(0, blockIndex) : all) {
      if (block.type === 'thinking') reasoning.push(block.signature);
      else blocks.push(serialize({ role, block }));
    }
  }
  return { after: blocks.join('\n'), reasoning };
}

function isSameConversation(then: Written | undefined, now: Written): boolean {
  if (then?.after !== now.after) return false;
  const kept = now.reasoning.length === 0 ? [] : then.reasoning.slice(-now.reasoning.length);
  return serialize(kept) === serialize(now.reasoning);
}

/** Whether an item of `body.input` is sent back by its id without the reasoning before it. */
function carriesOrphanedItem(body: Json): boolean {
  const ids = (body.input as Json[]).map(({ id }) => String(id));
  return ids.some((id) => {
    const answer = /^(?:msg|fc)_(\d+)$/.exec(id)?.[1];
    return answer !== undefined && !ids.includes(`rs_${answer}`);
  });
}

/** Whether an earlier answer is sent back without its reasoning, in a request that has tools: some
 *  `openai-completions` providers document a 400 for it. */
function lacksReasoning(body: Json): boolean {
  return (
    !isSummaryRequest(body) &&
    (body.messages as Json[]).some(
      ({ role, reasoning_content: reasoning }) => role === 'assistant' && !reasoning,
    )
  );
}

function anthropicEvents(reply: Answer, index: number): Json[] {
  const isText = 'text' in reply;
  return [
    {
      type: 'message_start',
      message: {
        id: `msg_${index}`,
        type: 'message',
        role: 'assistant',
        model: 'fake-model',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: reply.inputTokens ?? 10, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: `signature-${index}` },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: isText
        ? { type: 'text', text: '' }
        : { type: 'tool_use', id: `toolu_${index}`, name: reply.toolUse.name, input: {} },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: isText
        ? { type: 'text_delta', text: reply.text }
        : { type: 'input_json_delta', partial_json: JSON.stringify(reply.toolUse.input) },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: isText ? 'end_turn' : 'tool_use', stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: 'message_stop' },
  ];
}

function completionChunks(reply: Answer, index: number): Json[] {
  const chunk = (rest: Json): Json => ({
    id: `chatcmpl-${index}`,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fake-model',
    ...rest,
  });
  const choice = (delta: Json, finish: string | null = null) =>
    chunk({ choices: [{ index: 0, delta, finish_reason: finish }] });
  const input = reply.inputTokens ?? 10;
  return [
    choice({ role: 'assistant', reasoning_content: `reasoning ${index}` }),
    'text' in reply
      ? choice({ content: reply.text })
      : choice({
          tool_calls: [
            {
              index: 0,
              id: `call_${index}`,
              type: 'function',
              function: {
                name: reply.toolUse.name,
                arguments: JSON.stringify(reply.toolUse.input),
              },
            },
          ],
        }),
    choice({}, 'text' in reply ? 'stop' : 'tool_calls'),
    chunk({
      choices: [],
      usage: { prompt_tokens: input, completion_tokens: 5, total_tokens: input + 5 },
    }),
  ];
}

function responsesEvents(reply: Answer, index: number): Json[] {
  const reasoning = {
    type: 'reasoning',
    id: `rs_${index}`,
    summary: [],
    encrypted_content: `encrypted-${index}`,
  };
  const answer =
    'text' in reply
      ? {
          type: 'message',
          id: `msg_${index}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: reply.text, annotations: [] }],
        }
      : {
          type: 'function_call',
          id: `fc_${index}`,
          call_id: `call_${index}`,
          status: 'completed',
          name: reply.toolUse.name,
          arguments: JSON.stringify(reply.toolUse.input),
        };
  const input = reply.inputTokens ?? 10;
  const events: Json[] = [{ type: 'response.created', response: { id: `resp_${index}` } }];
  for (const [at, item] of [reasoning, answer].entries()) {
    events.push(
      { type: 'response.output_item.added', output_index: at, item },
      { type: 'response.output_item.done', output_index: at, item },
    );
  }
  events.push({
    type: 'response.completed',
    response: {
      id: `resp_${index}`,
      status: 'completed',
      output: [reasoning, answer],
      usage: { input_tokens: input, output_tokens: 5, total_tokens: input + 5 },
    },
  });
  return events;
}

function tokensOf(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) < 128) ascii += 1;
  return Math.ceil(ascii / 4) + (text.length - ascii);
}

const PATHS: Record<ModelApi, string> = {
  'anthropic-messages': '/v1/messages',
  'openai-completions': '/v1/chat/completions',
  'openai-responses': '/v1/responses',
};

const EVENTS: Record<ModelApi, (reply: Answer, index: number) => Json[]> = {
  'anthropic-messages': anthropicEvents,
  'openai-completions': completionChunks,
  'openai-responses': responsesEvents,
};

export async function startFakeModel(
  api: ModelApi,
  replies: readonly FakeModelReply[],
  options: {
    readonly checksHistory?: boolean;
    readonly contextWindow?: number | Readonly<Record<string, number>>;
    /** Instead of {@link FAKE_SUMMARY}. */
    readonly summary?: string;
  } = {},
): Promise<FakeModel> {
  const requests: Json[] = [];
  const refused: boolean[] = [];
  /** By signature. */
  const written = new Map<unknown, Written>();
  let answered = 0;
  let scripted = 0;

  function carriesForeignReasoning(body: Json): boolean {
    return (body.messages as Json[]).some(
      (message, messageIndex) =>
        Array.isArray(message.content) &&
        message.content.some(
          (block: Json, blockIndex) =>
            block.type === 'thinking' &&
            !isSameConversation(
              written.get(block.signature),
              writtenAfter(body, messageIndex, blockIndex),
            ),
        ),
    );
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      if (req.method !== 'POST' || !req.url?.startsWith(PATHS[api])) {
        sendError(res, 404, 'not_found', String(req.url));
        return;
      }
      const body = JSON.parse(raw) as Json;
      requests.push(body);
      const refuse = options.checksHistory === true && carriesForeignReasoning(body);
      refused.push(refuse);
      if (refuse) {
        sendError(res, 400, 'invalid_request_error', FOREIGN_REASONING_ERROR);
        return;
      }
      if (api === 'openai-responses' && carriesOrphanedItem(body)) {
        sendError(res, 400, 'invalid_request_error', 'item without its required reasoning item');
        return;
      }
      if (api === 'openai-completions' && lacksReasoning(body)) {
        sendError(res, 400, 'invalid_request_error', 'reasoning_content must be passed back');
        return;
      }
      const tokens = tokensOf(raw);
      const contextWindow =
        typeof options.contextWindow === 'object'
          ? options.contextWindow[String(body.model)]
          : options.contextWindow;
      if (contextWindow !== undefined && tokens > contextWindow) {
        const message = `prompt is too long: ${tokens} tokens > ${contextWindow} maximum`;
        sendError(res, 400, 'invalid_request_error', message);
        return;
      }
      const reply = isSummaryRequest(body)
        ? { text: options.summary ?? FAKE_SUMMARY }
        : replies[scripted];
      if (!isSummaryRequest(body)) scripted += 1;
      answered += 1;
      if (!reply || 'error' in reply) {
        sendError(res, 400, 'invalid_request_error', reply?.error ?? 'unscripted');
        return;
      }
      if (api === 'anthropic-messages') {
        written.set(
          `signature-${answered}`,
          writtenAfter(body, (body.messages as Json[]).length, 0),
        );
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const answer = contextWindow === undefined ? reply : { ...reply, inputTokens: tokens };
      for (const event of EVENTS[api](answer, answered)) {
        const name = event.type === undefined ? '' : `event: ${String(event.type)}\n`;
        res.write(`${name}data: ${JSON.stringify(event)}\n\n`);
      }
      if (api === 'openai-completions') res.write('data: [DONE]\n\n');
      res.end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    refused,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

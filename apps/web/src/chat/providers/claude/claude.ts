import { ChatAuthError, type ChatEvents, type ChatModel, type ChatProvider, type ChatReply, type ChatTransport, type ChatTurn, type NativeToolCall, type SendOptions } from '../../provider';
import { callText, httpError, lastEvent, parseArguments, parseObject, takeEvents, type SseEvent } from '../shared';

/**
 * Claude through Anthropic's Messages API (POST /v1/messages, https://docs.anthropic.com/en/api/messages):
 * tools as `tools[].input_schema`, Claude's calls as `tool_use` blocks, results back as
 * `tool_result` blocks (pictures as `image` blocks inside them), replies streamed as server-sent
 * events (message_start, content_block_start/delta/stop, message_delta, message_stop, error).
 */

/** The models offered even when the model list cannot be read. */
export const CLAUDE_MODELS: readonly { id: string; label: string }[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
  { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
];
export const CLAUDE_DEFAULT_MODEL = 'claude-sonnet-5';

/** The Messages API needs a ceiling on a reply's length; long enough for any chat answer. */
const MAX_TOKENS = 8192;

type Block = Record<string, unknown>;

/** One turn as a Messages API message. Tool results come first in a user turn, as the API asks. */
function claudeMessage(turn: ChatTurn): { role: 'user' | 'assistant'; content: Block[] } {
  const content: Block[] = [];
  for (const r of turn.toolResults ?? []) {
    const parts: Block[] = [{ type: 'text', text: r.text || '(no output)' }];
    for (const img of r.images ?? []) parts.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } });
    content.push({ type: 'tool_result', tool_use_id: r.callId, content: parts, ...(r.ok ? {} : { is_error: true }) });
  }
  if (turn.text) content.push({ type: 'text', text: turn.text });
  for (const c of turn.toolCalls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
  // The API refuses a message with no content (a reply that said nothing).
  if (!content.length) content.push({ type: 'text', text: '…' });
  return { role: turn.role, content };
}

/** The Messages API request for a conversation. */
export function claudeRequest(turns: readonly ChatTurn[], modelId: string, options: SendOptions = {}, stream = true): Record<string, unknown> {
  const request: Record<string, unknown> = { model: modelId, max_tokens: MAX_TOKENS, messages: turns.map(claudeMessage), stream };
  if (options.system) request.system = options.system;
  if (options.tools?.length) request.tools = options.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  return request;
}

/** Builds a reply from the stream's events as they come. */
class ReplyBuilder {
  reply: ChatReply = { text: '', sources: [] };
  private blocks = new Map<number, { kind: 'text' } | { kind: 'tool'; id: string; name: string; json: string; input: unknown }>();
  failure: Error | null = null;
  private events: ChatEvents;
  constructor(events: ChatEvents) {
    this.events = events;
  }

  take(ev: SseEvent) {
    const data = parseObject(ev.data);
    if (!data) return;
    const type = typeof data.type === 'string' ? data.type : ev.event;
    const index = typeof data.index === 'number' ? data.index : -1;
    if (type === 'content_block_start') {
      const block = (data.content_block ?? {}) as { type?: unknown; id?: unknown; name?: unknown; input?: unknown; text?: unknown };
      if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') this.blocks.set(index, { kind: 'tool', id: block.id, name: block.name, json: '', input: block.input });
      else if (block.type === 'text') {
        this.blocks.set(index, { kind: 'text' });
        if (typeof block.text === 'string' && block.text) this.text(block.text);
      }
    } else if (type === 'content_block_delta') {
      const delta = (data.delta ?? {}) as { type?: unknown; text?: unknown; partial_json?: unknown };
      const block = this.blocks.get(index);
      if (delta.type === 'text_delta' && typeof delta.text === 'string') this.text(delta.text);
      else if (delta.type === 'input_json_delta' && block?.kind === 'tool' && typeof delta.partial_json === 'string') block.json += delta.partial_json;
    } else if (type === 'error') {
      const error = (data.error ?? {}) as { type?: unknown; message?: unknown };
      this.failure = new Error(typeof error.message === 'string' && error.message ? `Claude stopped: ${error.message}` : 'Claude stopped with an error.');
    }
  }

  private text(delta: string) {
    this.reply.text += delta;
    this.events.onText?.(delta);
  }

  /** The reply with its tool calls, in the order Claude wrote them. */
  finish(): ChatReply {
    const calls: NativeToolCall[] = [...this.blocks.entries()]
      .sort(([a], [b]) => a - b)
      .flatMap(([, b]) => (b.kind === 'tool' ? [{ id: b.id, name: b.name, ...parseArguments(b.json || b.input) }] : []));
    return calls.length ? { ...this.reply, toolCalls: calls } : this.reply;
  }
}

/** A Message object (a reply that was not streamed) as a reply. */
export function claudeMessageReply(message: Record<string, unknown>, events: ChatEvents): ChatReply {
  const content = Array.isArray(message.content) ? (message.content as { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown }[]) : [];
  const text = content.map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
  if (text) events.onText?.(text);
  const calls = content.filter((b) => b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string').map((b) => ({ id: b.id as string, name: b.name as string, ...parseArguments(b.input) }));
  return { text, sources: [], ...(calls.length ? { toolCalls: calls } : {}) };
}

export class ClaudeProvider implements ChatProvider {
  readonly id = 'claude';
  readonly toolMode = 'native' as const;
  readonly nativeImages = true;
  private transport: ChatTransport;
  private stream: boolean;

  constructor(transport: ChatTransport, options: { stream?: boolean } = {}) {
    this.transport = transport;
    this.stream = options.stream ?? true;
  }

  /** The three current models, then any others the account's model list has. */
  async models(signal?: AbortSignal): Promise<ChatModel[]> {
    const fixed: ChatModel[] = CLAUDE_MODELS.map((m) => ({ id: m.id, label: m.label, group: 'models' }));
    let listed: { id?: unknown; display_name?: unknown }[] = [];
    try {
      const res = await callText(this.transport, 'models', {}, signal);
      if (res.status === 401) throw new ChatAuthError();
      const data = res.status >= 200 && res.status < 300 ? parseObject(res.text)?.data : null;
      if (Array.isArray(data)) listed = data as typeof listed;
    } catch (err) {
      if (signal?.aborted || err instanceof ChatAuthError) throw err;
    }
    const more = listed
      .filter((m) => typeof m.id === 'string' && m.id && !fixed.some((f) => f.id === m.id))
      .map((m): ChatModel => ({ id: m.id as string, label: typeof m.display_name === 'string' && m.display_name ? m.display_name : (m.id as string), group: 'more' }));
    return [...fixed, ...more];
  }

  async send(turns: readonly ChatTurn[], modelId: string, events: ChatEvents, signal?: AbortSignal, options: SendOptions = {}): Promise<ChatReply> {
    const builder = new ReplyBuilder(events);
    const state = { buf: '' };
    let raw = '';
    let parsedAny = false;
    const take = (ev: SseEvent) => {
      if (builder.failure) return;
      parsedAny = true;
      builder.take(ev);
    };
    const result = await this.transport('chat', claudeRequest(turns, modelId, options, this.stream), (chunk) => {
      raw += chunk;
      for (const ev of takeEvents(state, chunk)) take(ev);
    }, signal);
    if (result.status < 200 || result.status >= 300) throw httpError('Claude', result.status, result.retryAfter, raw, [429, 529]);
    const rest = lastEvent(state);
    if (rest) take(rest);
    if (builder.failure) throw builder.failure;
    // Not streamed (a proxy, or stream off): one Message object.
    if (!parsedAny || !raw.trimStart().startsWith('event:')) {
      const message = parseObject(raw);
      if (message?.type === 'message') return claudeMessageReply(message, events);
    }
    return builder.finish();
  }
}

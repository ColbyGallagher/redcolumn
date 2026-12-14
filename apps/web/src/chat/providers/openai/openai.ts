import { ChatAuthError, ToolsUnsupportedError, type ChatEvents, type ChatModel, type ChatProvider, type ChatReply, type ChatTransport, type ChatTurn, type NativeToolCall, type SendOptions, type ToolMode } from '../../provider';
import { callText, httpError, lastEvent, parseArguments, parseObject, takeEvents, type SseEvent } from '../shared';

/**
 * ChatGPT through OpenAI's Chat Completions API (POST /v1/chat/completions,
 * https://platform.openai.com/docs/api-reference/chat), which many other servers speak too
 * (OpenRouter, Ollama, LM Studio, vLLM). Tools as `tools[].function`, the model's calls as
 * `tool_calls`, results back as `role: "tool"` messages; replies streamed as `data:` events
 * ending with `data: [DONE]`.
 */

export const OPENAI_DEFAULT_MODEL = 'gpt-5';

/** OpenAI's list has every model (speech, images, embeddings); only chat models go in the menu. */
export function isOpenAIChatModel(id: string): boolean {
  return /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|transcribe|tts|image|search|embedding|instruct|moderation)/.test(id);
}

type Message = Record<string, unknown>;

/** A conversation as Chat Completions messages. Pictures follow the tool results as a user message, which can carry images. */
export function openaiMessages(turns: readonly ChatTurn[], system: string | undefined, images: boolean): Message[] {
  const out: Message[] = system ? [{ role: 'system', content: system }] : [];
  for (const turn of turns) {
    if (turn.role === 'assistant') {
      const calls = (turn.toolCalls ?? []).map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
      out.push({ role: 'assistant', content: turn.text || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const r of turn.toolResults ?? []) out.push({ role: 'tool', tool_call_id: r.callId, content: r.text || '(no output)' });
    const pictures = images ? (turn.toolResults ?? []).flatMap((r) => (r.images ?? []).map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } }))) : [];
    if (pictures.length) out.push({ role: 'user', content: [{ type: 'text', text: 'The pictures the tools above returned.' }, ...pictures] });
    if (turn.text || !turn.toolResults?.length) out.push({ role: 'user', content: turn.text });
  }
  return out;
}

/** The Chat Completions request for a conversation. */
export function openaiRequest(turns: readonly ChatTurn[], modelId: string, options: SendOptions, stream: boolean, images: boolean): Record<string, unknown> {
  const request: Record<string, unknown> = { model: modelId, messages: openaiMessages(turns, options.system, images), stream };
  if (options.tools?.length) request.tools = options.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
  return request;
}

/** Builds a reply from streamed chunks; tool calls arrive in pieces keyed by `index`. */
class ReplyBuilder {
  reply: ChatReply = { text: '', sources: [] };
  private calls = new Map<number, { id: string; name: string; args: string }>();
  failure: Error | null = null;
  private events: ChatEvents;
  private name: string;
  constructor(name: string, events: ChatEvents) {
    this.name = name;
    this.events = events;
  }

  take(ev: SseEvent) {
    if (ev.data.trim() === '[DONE]') return;
    const data = parseObject(ev.data);
    if (!data) return;
    if (data.error) {
      const error = data.error as { message?: unknown };
      this.failure = new Error(`${this.name} stopped: ${typeof error.message === 'string' ? error.message : String(data.error)}`);
      return;
    }
    const choice = (Array.isArray(data.choices) ? data.choices[0] : null) as { delta?: { content?: unknown; tool_calls?: unknown } } | null;
    const delta = choice?.delta;
    if (!delta) return;
    if (typeof delta.content === 'string' && delta.content) {
      this.reply.text += delta.content;
      this.events.onText?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const piece of delta.tool_calls as { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]) {
        const index = typeof piece.index === 'number' ? piece.index : this.calls.size;
        const call = this.calls.get(index) ?? { id: '', name: '', args: '' };
        if (typeof piece.id === 'string' && piece.id) call.id = piece.id;
        if (typeof piece.function?.name === 'string') call.name += piece.function.name;
        if (typeof piece.function?.arguments === 'string') call.args += piece.function.arguments;
        this.calls.set(index, call);
      }
    }
  }

  finish(): ChatReply {
    const calls: NativeToolCall[] = [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, c]) => c.name)
      .map(([i, c]) => ({ id: c.id || `call_${i}`, name: c.name, ...parseArguments(c.args) }));
    return calls.length ? { ...this.reply, toolCalls: calls } : this.reply;
  }
}

/** A whole completion (a reply that was not streamed) as a reply. */
export function completionReply(completion: Record<string, unknown>, events: ChatEvents): ChatReply {
  const choice = (Array.isArray(completion.choices) ? completion.choices[0] : null) as { message?: { content?: unknown; tool_calls?: unknown } } | null;
  const message = choice?.message ?? {};
  const text = typeof message.content === 'string' ? message.content : '';
  if (text) events.onText?.(text);
  const raw = Array.isArray(message.tool_calls) ? (message.tool_calls as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]) : [];
  const calls = raw.filter((c) => typeof c.function?.name === 'string').map((c, i) => ({ id: typeof c.id === 'string' && c.id ? c.id : `call_${i}`, name: c.function!.name as string, ...parseArguments(c.function!.arguments) }));
  return { text, sources: [], ...(calls.length ? { toolCalls: calls } : {}) };
}

export interface OpenAIProviderOptions {
  id?: string;
  /** The service's name in error messages. */
  name?: string;
  stream?: boolean;
  /** Pictures go to the model as image_url parts. */
  images?: boolean;
  /** Keep only chat models from the model list (OpenAI's own list has every kind). */
  filterModels?: boolean;
  /**
   * A server that refuses tool definitions (it answers 400, 404, 422 or 501 to a request with
   * them) is asked again with the text tool loop instead. Off for OpenAI itself, which takes them.
   */
  fallbackToText?: boolean;
  /** A model to list even if the server's list does not have it (typed at sign-in). */
  extraModel?: string;
}

/** Statuses that mean the request was refused as a whole, as a server without tools refuses one with them. */
const REFUSED = new Set([400, 404, 405, 422, 501]);

export class OpenAIProvider implements ChatProvider {
  readonly id: string;
  toolMode: ToolMode = 'native';
  readonly nativeImages: boolean;
  private transport: ChatTransport;
  private options: OpenAIProviderOptions;
  /** True from switching to text tools until a request without tools has worked: if it fails too, tools were not the problem. */
  private probing = false;

  constructor(transport: ChatTransport, options: OpenAIProviderOptions = {}) {
    this.transport = transport;
    this.options = options;
    this.id = options.id ?? 'openai';
    this.nativeImages = options.images ?? true;
  }

  private get name() {
    return this.options.name ?? 'OpenAI';
  }

  async models(signal?: AbortSignal): Promise<ChatModel[]> {
    let ids: string[] = [];
    try {
      const res = await callText(this.transport, 'models', {}, signal);
      if (res.status === 401) throw new ChatAuthError();
      const data = res.status >= 200 && res.status < 300 ? parseObject(res.text)?.data : null;
      if (Array.isArray(data)) ids = (data as { id?: unknown }[]).map((m) => m.id).filter((id): id is string => typeof id === 'string' && !!id);
    } catch (err) {
      if (signal?.aborted || err instanceof ChatAuthError) throw err;
    }
    if (this.options.filterModels) ids = ids.filter(isOpenAIChatModel);
    ids = [...new Set(ids)].sort();
    const extra = this.options.extraModel;
    if (extra && !ids.includes(extra)) ids.unshift(extra);
    return ids.map((id) => ({ id, label: id, group: 'models' }));
  }

  async send(turns: readonly ChatTurn[], modelId: string, events: ChatEvents, signal?: AbortSignal, options: SendOptions = {}): Promise<ChatReply> {
    const stream = this.options.stream ?? true;
    const builder = new ReplyBuilder(this.name, events);
    const state = { buf: '' };
    let raw = '';
    let parsedAny = false;
    const take = (ev: SseEvent) => {
      if (builder.failure) return;
      parsedAny = true;
      builder.take(ev);
    };
    const withTools = !!options.tools?.length;
    const result = await this.transport('chat', openaiRequest(turns, modelId, options, stream, this.nativeImages), (chunk) => {
      raw += chunk;
      for (const ev of takeEvents(state, chunk)) take(ev);
    }, signal);
    if (result.status < 200 || result.status >= 300) {
      if (withTools && this.options.fallbackToText && REFUSED.has(result.status)) {
        this.toolMode = 'text';
        this.probing = true;
        throw new ToolsUnsupportedError();
      }
      if (this.probing) {
        // Without tools it fails the same way: tools were not the problem.
        this.probing = false;
        this.toolMode = 'native';
      }
      throw httpError(this.name, result.status, result.retryAfter, raw);
    }
    this.probing = false;
    const rest = lastEvent(state);
    if (rest) take(rest);
    if (builder.failure) throw builder.failure;
    if (!parsedAny || !/^\s*data:/.test(raw)) {
      const completion = parseObject(raw);
      if (completion && Array.isArray(completion.choices)) return completionReply(completion, events);
    }
    return builder.finish();
  }
}

import type { GleanPath } from '../../../desktop/src/glean/origin';
import { safeHref } from '../chat/markdown';
import { ChatAuthError, ChatBusyError, type ChatEvents, type ChatImage, type ChatModel, type ChatProvider, type ChatReply, type ChatSource, type ChatTurn } from '../chat/provider';

/**
 * Glean's Chat API (POST /rest/api/v1/chat) and agent list (POST /api/agents/search, or the older
 * POST /rest/api/v1/agents/search), as Glean's client and platform OpenAPI specs describe them.
 * Glean has no field for tools a client provides, so the Chat panel's text tool loop (chat/textToolLoop.ts)
 * runs on top of this.
 */

/** The calls the app makes (GLEAN_API). The desktop main process refuses any other path. */
export type { GleanPath };

export interface GleanResult {
  status: number;
  /** Retry-After, when Glean sent one. */
  retryAfter: string | null;
}

/**
 * Sends one JSON request to the signed-in Glean instance and hands back the body as it arrives.
 * The desktop app sends it from its main process, which holds the token (host.ts); a browser
 * fetches it itself (browserTransport.ts). Resolves once the body has ended.
 */
export type GleanTransport = (path: GleanPath, body: unknown, onChunk: (text: string) => void, signal?: AbortSignal) => Promise<GleanResult>;

/** Agent types `agentConfig.agent` takes. FAST, ADVANCED and AUTO replace DEFAULT, GPT and UNIVERSAL, which Glean is retiring. */
export const GLEAN_AGENT_TYPES = ['AUTO', 'FAST', 'ADVANCED', 'DEFAULT', 'GPT', 'UNIVERSAL'] as const;
export type GleanAgentType = (typeof GLEAN_AGENT_TYPES)[number];

/** Custom agents are picked with this prefix on their id, agent types with none. */
const AGENT_PREFIX = 'agent:';

/** Agents asked for in one request (the Platform API's page size). */
const AGENT_PAGE_SIZE = 100;

/** Agents read for the model menu unless told otherwise (Preferences › Interface › Chat). */
export const DEFAULT_MAX_AGENTS = 1000;

export interface GleanProviderOptions {
  /** Most agents read for the model menu; read when the menu is filled. */
  maxAgents?: () => number;
}

export interface GleanModelLabels {
  agentType: (type: GleanAgentType) => { label: string; description: string };
}

interface WireFragment {
  text?: unknown;
  citation?: { sourceDocument?: { title?: unknown; url?: unknown } };
}

interface WireMessage {
  author?: unknown;
  messageType?: unknown;
  fragments?: WireFragment[] | null;
}

/** One line of a streamed reply, or the whole reply when it is not streamed (ChatResponse). */
interface WireResponse {
  messages?: WireMessage[];
}

/** Splits a stream into lines; a chunk that ends mid-line waits in `state.buf`. */
export function takeLines(state: { buf: string }, chunk: string): string[] {
  state.buf += chunk;
  const parts = state.buf.split('\n');
  state.buf = parts.pop() ?? '';
  return parts.map((line) => line.replace(/\r$/, '')).filter((line) => line.trim() !== '');
}

/**
 * The conversation as Glean takes it: ChatMessage objects, **most recent first** (ChatRequestBase.messages).
 */
export function gleanMessages(turns: readonly ChatTurn[]) {
  return turns
    .map((turn) => ({ author: turn.role === 'user' ? 'USER' : 'GLEAN_AI', messageType: 'CONTENT', fragments: [{ text: turn.text }], ...(turn.fileIds?.length ? { uploadedFileIds: turn.fileIds } : {}) }))
    .reverse();
}

/** The ChatRequest for a conversation and a picked model. */
export function gleanChatRequest(turns: readonly ChatTurn[], modelId: string): Record<string, unknown> {
  const request: Record<string, unknown> = { messages: gleanMessages(turns), stream: true, saveChat: false };
  if (modelId.startsWith(AGENT_PREFIX)) request.agentId = modelId.slice(AGENT_PREFIX.length);
  else request.agentConfig = { agent: (GLEAN_AGENT_TYPES as readonly string[]).includes(modelId) ? modelId : 'AUTO' };
  return request;
}

/** Folds one ChatResponse into the reply so far. Throws on an ERROR message. */
export function foldResponse(reply: ChatReply, response: WireResponse, events: ChatEvents) {
  for (const message of response.messages ?? []) {
    if (message.author !== undefined && message.author !== 'GLEAN_AI') continue;
    const type = typeof message.messageType === 'string' ? message.messageType : 'CONTENT';
    const fragments = Array.isArray(message.fragments) ? message.fragments : [];
    const text = fragments.map((f) => (typeof f?.text === 'string' ? f.text : '')).join('');
    if (type === 'ERROR') throw new Error(text.trim() || 'Glean could not answer.');
    if (type === 'UPDATE' || type === 'HEADING') {
      if (text.trim()) events.onStatus?.(text.trim());
      continue;
    }
    if (type !== 'CONTENT') continue;
    for (const fragment of fragments) {
      const doc = fragment?.citation?.sourceDocument;
      // Sources open as links: web addresses only, as for links in the reply (no javascript: or file:).
      const url = doc && typeof doc.url === 'string' ? safeHref(doc.url) : null;
      if (url && !reply.sources.some((s) => s.url === url)) {
        reply.sources.push({ title: typeof doc!.title === 'string' && doc!.title ? doc!.title : url, url });
      }
    }
    if (text) {
      reply.text += text;
      events.onText?.(text);
    }
  }
}

/** What an error body says: its message, or the start of the text. */
function detailOf(body: string): string {
  try {
    const json = JSON.parse(body) as { message?: unknown; error?: unknown };
    return typeof json.message === 'string' ? json.message : typeof json.error === 'string' ? json.error : '';
  } catch {
    return body.trim().slice(0, 300);
  }
}

function errorOf(status: number, retryAfter: string | null, body: string): Error {
  if (status === 401 || status === 403) return new ChatAuthError();
  if (status === 429) {
    const seconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : null;
    return new ChatBusyError(seconds);
  }
  const detail = detailOf(body);
  if (status === 202) return new Error('Glean is still answering an earlier message in this chat.');
  if (status === 408) return new Error('Glean took too long to answer.');
  return new Error(detail ? `Glean answered ${status}: ${detail}` : `Glean answered ${status}.`);
}

export class GleanProvider implements ChatProvider {
  readonly id = 'glean';
  /** Glean's Chat API takes no tool definitions: the prompt-and-parse loop runs on top. */
  readonly toolMode = 'text' as const;
  private transport: GleanTransport;
  private labels: GleanModelLabels;
  private maxAgents: () => number;

  constructor(transport: GleanTransport, labels: GleanModelLabels, options: GleanProviderOptions = {}) {
    this.transport = transport;
    this.labels = labels;
    this.maxAgents = options.maxAgents ?? (() => DEFAULT_MAX_AGENTS);
  }

  /** The agent types, then the custom agents Glean lists for this person. */
  async models(signal?: AbortSignal): Promise<ChatModel[]> {
    const modes: ChatModel[] = GLEAN_AGENT_TYPES.map((type) => ({ id: type, ...this.labels.agentType(type), group: 'modes' }));
    // Agents are optional: a token without the AGENTS scope still chats with the agent types.
    const agents = (await this.platformAgents(signal)) ?? (await this.legacyAgents(signal)) ?? [];
    const custom: ChatModel[] = [];
    const seen = new Set<string>();
    for (const agent of agents as { agent_id?: unknown; name?: unknown; description?: unknown; is_draft?: unknown; trigger?: { type?: unknown }; capabilities?: Record<string, unknown> }[]) {
      if (typeof agent?.agent_id !== 'string' || !agent.agent_id || typeof agent.name !== 'string' || seen.has(agent.agent_id)) continue;
      // Chat runs only published agents whose trigger is a chat message (ChatRequest.agentId). The
      // older list has no trigger: there an agent that does not take messages is a form agent.
      if (agent.is_draft === true || (agent.trigger && agent.trigger.type !== 'CHAT_MESSAGE')) continue;
      if (agent.capabilities?.['ap.io.messages'] === false) continue;
      seen.add(agent.agent_id);
      custom.push({ id: AGENT_PREFIX + agent.agent_id, label: agent.name, group: 'agents', ...(typeof agent.description === 'string' && agent.description ? { description: agent.description } : {}) });
    }
    return [...modes, ...custom];
  }

  /** One call's JSON body, or null when it failed. 401 is a sign-in error. */
  private async call(path: GleanPath, body: unknown, signal?: AbortSignal): Promise<{ status: number; json: Record<string, unknown> | null }> {
    let text = '';
    let result: GleanResult;
    try {
      result = await this.transport(path, body, (chunk) => (text += chunk), signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      return { status: 0, json: null };
    }
    if (result.status === 401) throw new ChatAuthError();
    if (result.status < 200 || result.status >= 300) return { status: result.status, json: null };
    try {
      const json = JSON.parse(text) as unknown;
      return { status: result.status, json: json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : null };
    } catch {
      return { status: result.status, json: null };
    }
  }

  /**
   * The Platform API's agent search, a page at a time (`results`, or `agents` from servers that
   * predate it). Null when the instance does not have it, so the older list is tried.
   */
  private async platformAgents(signal?: AbortSignal): Promise<unknown[] | null> {
    const all: unknown[] = [];
    const max = Math.max(1, this.maxAgents());
    let cursor: string | null = null;
    for (let page = 0; all.length < max; page++) {
      const { json } = await this.call('agents', { page_size: Math.min(AGENT_PAGE_SIZE, max - all.length), ...(cursor ? { cursor } : {}) }, signal);
      if (!json) return page === 0 ? null : all;
      const list = Array.isArray(json.results) ? json.results : Array.isArray(json.agents) ? json.agents : null;
      if (!list) return page === 0 ? null : all;
      all.push(...list);
      cursor = json.has_more === true && typeof json.next_cursor === 'string' && json.next_cursor ? json.next_cursor : null;
      if (!cursor) break;
    }
    return all.slice(0, max);
  }

  /** The Client API's agent list (deprecated by Glean), for instances without the Platform API. */
  private async legacyAgents(signal?: AbortSignal): Promise<unknown[] | null> {
    const { json } = await this.call('agents/legacy', {}, signal);
    return json && Array.isArray(json.agents) ? json.agents : null;
  }

  /**
   * Uploads pictures with POST /rest/api/v1/uploadchatfiles (multipart), for a message to name in
   * uploadedFileIds. Throws with the reason when Glean refuses them or reports them failed.
   */
  async upload(images: readonly ChatImage[], signal?: AbortSignal): Promise<string[]> {
    let text = '';
    const result = await this.transport('files', { files: images }, (chunk) => (text += chunk), signal);
    // 403 here means pictures are not allowed (a token without the scope, files turned off), not a lost sign-in.
    if (result.status === 403) throw new Error(detailOf(text) ? `Glean answered 403: ${detailOf(text)}` : 'Glean answered 403.');
    if (result.status < 200 || result.status >= 300) throw errorOf(result.status, result.retryAfter, text);
    let files: unknown;
    try {
      files = (JSON.parse(text) as { files?: unknown }).files;
    } catch {
      files = null;
    }
    const list = Array.isArray(files) ? (files as { id?: unknown; metadata?: { status?: unknown; failureReason?: unknown } }[]) : [];
    const failed = list.find((f) => f?.metadata?.status === 'FAILED');
    if (failed) throw new Error(`Glean could not take the picture (${String(failed.metadata?.failureReason ?? 'failed')}).`);
    const ids = list.map((f) => f?.id).filter((id): id is string => typeof id === 'string' && !!id);
    if (ids.length !== images.length) throw new Error('Glean did not keep the picture.');
    return ids;
  }

  async send(turns: readonly ChatTurn[], modelId: string, events: ChatEvents, signal?: AbortSignal): Promise<ChatReply> {
    const reply: ChatReply = { text: '', sources: [] as ChatSource[] };
    const state = { buf: '' };
    let raw = '';
    let failure: Error | null = null;
    let parsedAny = false;
    const take = (line: string) => {
      if (failure) return;
      let parsed: WireResponse;
      try {
        parsed = JSON.parse(line) as WireResponse;
      } catch {
        return;
      }
      parsedAny = true;
      try {
        foldResponse(reply, parsed, events);
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
      }
    };
    const result = await this.transport('chat', gleanChatRequest(turns, modelId), (chunk) => {
      raw += chunk;
      for (const line of takeLines(state, chunk)) take(line);
    }, signal);
    if (result.status < 200 || result.status >= 300 || result.status === 202) throw errorOf(result.status, result.retryAfter, raw);
    if (state.buf.trim()) take(state.buf);
    // A reply that was not streamed may be one JSON object over several lines.
    if (!parsedAny && raw.trim()) take(raw);
    if (failure) throw failure;
    return reply;
  }
}

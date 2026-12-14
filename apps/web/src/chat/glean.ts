import { ChatAuthError, ChatBusyError, type ChatEvents, type ChatModel, type ChatProvider, type ChatReply, type ChatSource, type ChatTurn } from './provider';

/**
 * Glean's Chat API (POST /rest/api/v1/chat) and agent list (POST /rest/api/v1/agents/search), as
 * the client OpenAPI spec describes them. Glean has no field for tools a client provides, so the
 * Chat panel's tool loop (toolLoop.ts) runs on top of this.
 */

/** The two calls the app makes. The desktop main process refuses any other path. */
export type GleanPath = 'chat' | 'agents/search';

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

/** Agent types `agentConfig.agent` takes. FAST, ADVANCED and AUTO replace DEFAULT and GPT, which Glean is retiring. */
export const GLEAN_AGENT_TYPES = ['AUTO', 'FAST', 'ADVANCED', 'DEFAULT', 'GPT', 'UNIVERSAL'] as const;
export type GleanAgentType = (typeof GLEAN_AGENT_TYPES)[number];

/** Custom agents are picked with this prefix on their id, agent types with none. */
const AGENT_PREFIX = 'agent:';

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
    .map((turn) => ({ author: turn.role === 'user' ? 'USER' : 'GLEAN_AI', messageType: 'CONTENT', fragments: [{ text: turn.text }] }))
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
      if (doc && typeof doc.url === 'string' && doc.url && !reply.sources.some((s) => s.url === doc.url)) {
        reply.sources.push({ title: typeof doc.title === 'string' && doc.title ? doc.title : doc.url, url: doc.url });
      }
    }
    if (text) {
      reply.text += text;
      events.onText?.(text);
    }
  }
}

function errorOf(status: number, retryAfter: string | null, body: string): Error {
  if (status === 401 || status === 403) return new ChatAuthError();
  if (status === 429) {
    const seconds = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : null;
    return new ChatBusyError(seconds);
  }
  let detail = '';
  try {
    const json = JSON.parse(body) as { message?: unknown; error?: unknown };
    detail = typeof json.message === 'string' ? json.message : typeof json.error === 'string' ? json.error : '';
  } catch {
    detail = body.trim().slice(0, 300);
  }
  if (status === 202) return new Error('Glean is still answering an earlier message in this chat.');
  if (status === 408) return new Error('Glean took too long to answer.');
  return new Error(detail ? `Glean answered ${status}: ${detail}` : `Glean answered ${status}.`);
}

export class GleanProvider implements ChatProvider {
  readonly id = 'glean';
  private transport: GleanTransport;
  private labels: GleanModelLabels;

  constructor(transport: GleanTransport, labels: GleanModelLabels) {
    this.transport = transport;
    this.labels = labels;
  }

  /** The agent types, then the custom agents Glean lists for this person. */
  async models(signal?: AbortSignal): Promise<ChatModel[]> {
    const modes: ChatModel[] = GLEAN_AGENT_TYPES.map((type) => ({ id: type, ...this.labels.agentType(type), group: 'modes' }));
    let body = '';
    let result: GleanResult;
    try {
      result = await this.transport('agents/search', {}, (chunk) => (body += chunk), signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      return modes;
    }
    if (result.status === 401) throw new ChatAuthError();
    // Agents are optional: a token without the AGENTS scope still chats with the agent types.
    if (result.status < 200 || result.status >= 300) return modes;
    let agents: unknown;
    try {
      agents = (JSON.parse(body) as { agents?: unknown }).agents;
    } catch {
      return modes;
    }
    if (!Array.isArray(agents)) return modes;
    const custom: ChatModel[] = [];
    for (const agent of agents as { agent_id?: unknown; name?: unknown; description?: unknown }[]) {
      if (typeof agent?.agent_id !== 'string' || !agent.agent_id || typeof agent.name !== 'string') continue;
      custom.push({ id: AGENT_PREFIX + agent.agent_id, label: agent.name, group: 'agents', ...(typeof agent.description === 'string' && agent.description ? { description: agent.description } : {}) });
    }
    return [...modes, ...custom];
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

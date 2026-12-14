import { ToolsUnsupportedError, type ChatProvider, type ChatSource, type ChatTurn, type NativeToolResult, type ToolMode, type ToolSpec } from './provider';
import { runTextTurn } from './textToolLoop';

/**
 * One message of the person's, and the tool rounds it leads to, for any chat service. A service
 * with tool calls of its own (Claude, ChatGPT, most OpenAI-compatible servers) gets the tools as
 * definitions and asks for them with tool calls (runNativeTurn). One without (Glean, a server that
 * refuses tool definitions) gets the prompt-and-parse loop (textToolLoop.ts). Both run the tools
 * through the same ToolHost, so the same dispatcher and the same approval rules apply.
 */

export type { ToolSpec };

export interface ToolOutcome {
  ok: boolean;
  text: string;
  /** Pictures the tool returned (screenshot_view, get_page_image), passed on where the service takes them. */
  images?: { mimeType: string; data: string }[];
}

/** Lists the tools and runs one. `run` asks the person first where the chat's policy says to. */
export interface ToolHost {
  tools(): Promise<ToolSpec[]>;
  run(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome>;
}

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** What the Chat panel shows. Tool results go to the AI as user turns but show as tool rows. */
export type ChatEntry =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; sources: ChatSource[] }
  | { kind: 'tool'; name: string; arguments: Record<string, unknown>; ok: boolean; text: string }
  | { kind: 'notice'; code: 'stepLimit' | 'badToolCall'; detail: string };

export interface LoopEvents {
  /** A new reply started; its text follows in onText. */
  onReplyStart?: () => void;
  onText?: (delta: string) => void;
  onStatus?: (text: string) => void;
  /** A finished entry for the transcript. */
  onEntry?: (entry: ChatEntry) => void;
  /** A tool is about to run (it may be waiting for Allow). */
  onToolStart?: (call: ToolCall) => void;
}

export interface LoopOptions {
  provider: ChatProvider;
  modelId: string;
  host: ToolHost;
  /** The conversation so far, as sent to the service (tool results included). Not changed. */
  turns: readonly ChatTurn[];
  userText: string;
  /** Replies with tool calls allowed before the loop stops and says so. */
  maxSteps?: number;
  /** Text tool loop: malformed replies sent back to be corrected, in a row, before it gives up. Default 1. */
  reasks?: number;
  /** Text tool loop: tool calls taken from one reply. Default MAX_CALLS_PER_REPLY. */
  maxCallsPerReply?: number;
  /** Tool results longer than this many characters are cut. Default MAX_RESULT_CHARS. */
  maxResultChars?: number;
  /** Pictures passed on per round of tools, and the largest (bytes). Default DEFAULT_PICTURES. */
  pictures?: PictureLimits;
  /** More instructions for the AI (how this chat shows its answers). */
  guide?: string;
  events?: LoopEvents;
  signal?: AbortSignal;
}

/** Tool rounds per message the person sends. Each is one more request to the chat service. */
export const DEFAULT_MAX_STEPS = 12;

/** A tool result longer than this is cut, so one list does not fill the service's context. */
export const MAX_RESULT_CHARS = 30_000;

/** Pictures passed on per round of tools. */
export const MAX_PICTURES = 4;

/** Pictures from tool results passed on per round: how many, and how big each may be (bytes). */
export interface PictureLimits {
  count: number;
  maxBytes: number;
}

/** The desktop app's Glean upload takes at most 4 pictures of 8 MB (gleanOrigin.ts). */
export const DEFAULT_PICTURES: PictureLimits = { count: MAX_PICTURES, maxBytes: 8 * 1024 * 1024 };

/** Base64 is 4 characters for every 3 bytes. */
export const pictureBytes = (img: { data: string }) => (img.data.length * 3) / 4;

/** Who the AI is talking to, for every service. English: it is read by the AI. */
export const INTRO = 'You are chatting inside redcolumn, a PDF markup and construction takeoff app, and can use its tools on the drawings the person has open.';

/**
 * Checks a value against the subset of JSON Schema the tools use: type, properties, required,
 * additionalProperties: false, items, enum, minimum, maximum. Returns the first problem, or null.
 */
export function schemaError(schema: unknown, value: unknown, path = 'arguments'): string | null {
  if (!schema || typeof schema !== 'object') return null;
  const s = schema as {
    type?: unknown;
    properties?: Record<string, unknown>;
    required?: unknown;
    additionalProperties?: unknown;
    items?: unknown;
    enum?: unknown;
    minimum?: unknown;
    maximum?: unknown;
    anyOf?: unknown;
    oneOf?: unknown;
  };
  const alternatives = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (alternatives && alternatives.length && alternatives.every((alt) => schemaError(alt, value, path) !== null)) {
    return `${path} does not match any of the allowed forms`;
  }
  if (Array.isArray(s.enum) && !s.enum.some((option) => option === value)) return `${path} must be one of ${s.enum.map((e) => JSON.stringify(e)).join(', ')}`;
  const types = Array.isArray(s.type) ? (s.type as unknown[]) : typeof s.type === 'string' ? [s.type] : [];
  if (types.length && !types.some((t) => typeMatches(t, value))) return `${path} must be ${types.join(' or ')}`;
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) return `${path} must be at least ${s.minimum}`;
    if (typeof s.maximum === 'number' && value > s.maximum) return `${path} must be at most ${s.maximum}`;
  }
  if (Array.isArray(value) && s.items) {
    for (let i = 0; i < value.length; i++) {
      const problem = schemaError(s.items, value[i], `${path}[${i}]`);
      if (problem) return problem;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(s.required)) {
      for (const key of s.required) if (typeof key === 'string' && !(key in record)) return `${path}.${key} is required`;
    }
    const props = s.properties && typeof s.properties === 'object' ? s.properties : {};
    for (const [key, item] of Object.entries(record)) {
      if (Object.hasOwn(props, key)) {
        const problem = schemaError(props[key], item, `${path}.${key}`);
        if (problem) return problem;
      } else if (s.additionalProperties === false) return `${path}.${key} is not a known argument`;
    }
  }
  return null;
}

function typeMatches(type: unknown, value: unknown): boolean {
  switch (type) {
    case 'object':
      return !!value && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

/** A tool result cut to `max` characters (MAX_RESULT_CHARS unless set), saying how much was cut. */
export function cutResult(text: string, max = MAX_RESULT_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text;
}

/** Runs one tool, turning a throw (a denial, a failure) into a failed result. */
export async function runTool(host: ToolHost, call: ToolCall, signal?: AbortSignal): Promise<ToolOutcome> {
  try {
    return await host.run(call.name, call.arguments, signal);
  } catch (err) {
    return { ok: false, text: err instanceof Error && err.message ? err.message : 'The tool failed.' };
  }
}

/**
 * Sends the person's message and runs the tools the replies ask for, with the service's own tool
 * calls where it has them and the prompt-and-parse loop where it does not. Returns the
 * conversation to send next time (tool results included).
 */
export async function runChatTurn(options: LoopOptions): Promise<ChatTurn[]> {
  if (options.provider.toolMode === 'text') return runTextTurn(options);
  try {
    return await runNativeTurn(options);
  } catch (err) {
    // A server that refuses tool definitions (it said so on the first request): the same message, with text tools.
    // The provider switched itself to text tools when it threw.
    if (err instanceof ToolsUnsupportedError && (options.provider.toolMode as ToolMode) === 'text') return runTextTurn({ ...options, quietUser: true });
    throw err;
  }
}

/** The instructions for a service with tool calls of its own, sent as its system prompt. */
export function nativeSystem(guide = ''): string {
  return [INTRO, 'Tools that change a drawing may wait for the person to Allow them; a refusal comes back as a failed result.', ...(guide ? [guide] : [])].join('\n\n');
}

/**
 * The loop for a service with tool calls of its own. Each reply's calls are checked against the
 * tools' schemas, run in order, and their results (with any pictures) go back in the next turn.
 * At the step limit the calls are answered as not run, so the conversation stays one the service
 * accepts next time.
 */
export async function runNativeTurn(options: LoopOptions & { quietUser?: boolean }): Promise<ChatTurn[]> {
  const { provider, modelId, host, userText, events = {}, signal } = options;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const tools = await host.tools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const system = nativeSystem(options.guide);
  const turns: ChatTurn[] = [...options.turns, { role: 'user', text: userText }];
  if (!options.quietUser) events.onEntry?.({ kind: 'user', text: userText });
  let steps = 0;
  for (;;) {
    signal?.throwIfAborted();
    events.onReplyStart?.();
    const reply = await provider.send(turns, modelId, { onText: events.onText, onStatus: events.onStatus }, signal, { tools, system });
    const calls = reply.toolCalls ?? [];
    turns.push({ role: 'assistant', text: reply.text, ...(calls.length ? { toolCalls: calls } : {}) });
    if (reply.text.trim() || !calls.length) events.onEntry?.({ kind: 'assistant', text: reply.text, sources: reply.sources });
    if (!calls.length) return turns;
    if (steps >= maxSteps) {
      turns.push({ role: 'user', text: '', toolResults: calls.map((c) => ({ callId: c.id, name: c.name, ok: false, text: `Not run: the limit of ${maxSteps} rounds of tools for one message was reached.` })) });
      events.onEntry?.({ kind: 'notice', code: 'stepLimit', detail: String(maxSteps) });
      return turns;
    }
    steps++;
    const results: NativeToolResult[] = [];
    let pictures = 0;
    const limits = options.pictures ?? DEFAULT_PICTURES;
    for (const call of calls) {
      signal?.throwIfAborted();
      const tool = byName.get(call.name);
      const problem = call.argumentsError ?? (tool ? schemaError(tool.inputSchema, call.arguments) : `there is no tool called ${call.name}; use tool_search to find tools`);
      let outcome: ToolOutcome;
      if (problem) outcome = { ok: false, text: `${call.name}: ${problem}.` };
      else {
        events.onToolStart?.({ name: call.name, arguments: call.arguments });
        outcome = await runTool(host, call, signal);
        events.onEntry?.({ kind: 'tool', name: call.name, arguments: call.arguments, ok: outcome.ok, text: outcome.text });
      }
      const fitting = (outcome.images ?? []).filter((img) => pictureBytes(img) <= limits.maxBytes);
      const images = provider.nativeImages ? fitting.slice(0, Math.max(0, limits.count - pictures)) : [];
      pictures += images.length;
      const note = !outcome.images?.length || images.length ? '' : provider.nativeImages ? '\n[The picture was not passed on (Preferences limit the number and size of pictures sent). Use the text.]' : '\n[A picture could not be passed on: this chat service takes no pictures. Use the text.]';
      results.push({ callId: call.id, name: call.name, ok: outcome.ok, text: cutResult(outcome.text, options.maxResultChars) + note, ...(images.length ? { images } : {}) });
    }
    turns.push({ role: 'user', text: '', toolResults: results });
  }
}

/**
 * Reply text as a person should see it: tool-call and tool-result blocks of the prompt-and-parse
 * loop taken out, including one still arriving (an unclosed block, or the start of its fence at
 * the very end of the text). Text from other services passes through unchanged.
 */
export { displayText } from './textToolLoop';

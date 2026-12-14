/**
 * A chat backend the Chat panel can talk to (Claude, ChatGPT, an OpenAI-compatible server, Glean,
 * ...). A service plugs in with a ChatConnector (connector.ts) registered in registry.ts.
 */

/** A tool as the AI sees it: the local MCP server's tools/list entry. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** A picture: base64 bytes and their type. */
export interface ChatImage {
  name: string;
  mimeType: string;
  data: string;
}

/** A tool call the service asked for with its own tool-call format (tool_use, tool_calls). */
export interface NativeToolCall {
  /** The service's id for the call, sent back with its result. */
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Why the arguments could not be read (not JSON), when they could not. */
  argumentsError?: string;
}

/** A tool's result, going back to the service that asked for it. */
export interface NativeToolResult {
  callId: string;
  name: string;
  ok: boolean;
  text: string;
  images?: { mimeType: string; data: string }[];
}

/**
 * One message in the conversation, oldest first. Tool results go back to the AI as user turns:
 * as text (the prompt-and-parse loop) or as `toolResults` (a service with tool calls of its own).
 */
export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  /** Pictures uploaded with this turn (a screenshot a tool took), by the service's file id. */
  fileIds?: string[];
  /** An assistant turn's tool calls, for a service with tool calls of its own. */
  toolCalls?: NativeToolCall[];
  /** A user turn carrying the results of the previous turn's toolCalls. */
  toolResults?: NativeToolResult[];
}

/** Something the person can pick in the model menu: an agent type, a custom agent, a model. */
export interface ChatModel {
  id: string;
  label: string;
  description?: string;
  /** Shown as a group heading in the menu (the connector names the groups). */
  group: string;
}

export interface ChatSource {
  title: string;
  url: string;
}

export interface ChatReply {
  text: string;
  sources: ChatSource[];
  /** Tool calls, from a service with tool calls of its own. */
  toolCalls?: NativeToolCall[];
}

export interface ChatEvents {
  /** More of the reply's text, as it arrives. */
  onText?: (delta: string) => void;
  /** What the service says it is doing ("Searching…"), shown until the text starts. */
  onStatus?: (text: string) => void;
}

/** What a send carries besides the conversation, for a service with tool calls of its own. */
export interface SendOptions {
  /** The tools, as the service's tool definitions. */
  tools?: readonly ToolSpec[];
  /** Instructions for the AI (Claude's `system`, OpenAI's system message). */
  system?: string;
}

/**
 * How tools reach the AI. `native`: the service takes tool definitions and answers with tool calls.
 * `text`: it cannot (Glean), so the tools are described in the first message and asked for with
 * fenced blocks (textToolLoop.ts).
 */
export type ToolMode = 'native' | 'text';

export interface ChatProvider {
  readonly id: string;
  /** How tools reach the AI. A provider may switch to `text` when its server turns out to take no tools. */
  readonly toolMode: ToolMode;
  /** True when pictures can go in a message as image blocks (screenshot_view results). */
  readonly nativeImages?: boolean;
  /** Models and agents the signed-in account can use. */
  models(signal?: AbortSignal): Promise<ChatModel[]>;
  /** Sends the whole conversation and streams the reply to `events`. */
  send(turns: readonly ChatTurn[], modelId: string, events: ChatEvents, signal?: AbortSignal, options?: SendOptions): Promise<ChatReply>;
  /** Uploads pictures for the next turn and returns their ids. Absent when the service takes none this way. */
  upload?(images: readonly ChatImage[], signal?: AbortSignal): Promise<string[]>;
}

/** The service said the sign-in is missing or expired. */
export class ChatAuthError extends Error {
  constructor(message = 'Sign in again.') {
    super(message);
    this.name = 'ChatAuthError';
  }
}

/** The service is rate limiting; `retryAfterSeconds` when it said how long to wait. */
export class ChatBusyError extends Error {
  readonly retryAfterSeconds: number | null;
  constructor(retryAfterSeconds: number | null) {
    super('The chat service is busy.');
    this.retryAfterSeconds = retryAfterSeconds;
    this.name = 'ChatBusyError';
  }
}

/** The server refused tool definitions but answers without them: the loop goes on with text tools. */
export class ToolsUnsupportedError extends Error {
  constructor() {
    super('This server does not take tool definitions.');
    this.name = 'ToolsUnsupportedError';
  }
}

/** Retry-After as seconds, when it is a plain number. */
export function retryAfterSeconds(value: string | null): number | null {
  return value !== null && /^\d+$/.test(value.trim()) ? Number(value) : null;
}

/**
 * One request to a chat service, wherever the app runs: the desktop app sends it from its main
 * process, which holds the key; a browser fetches it itself. `call` names the request (the
 * service's table says where it goes); the body streams to `onChunk`; resolves once it has ended.
 */
export type ChatTransport = (call: string, body: unknown, onChunk: (text: string) => void, signal?: AbortSignal) => Promise<{ status: number; retryAfter: string | null }>;

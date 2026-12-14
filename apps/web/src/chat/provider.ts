/**
 * A chat backend the Chat panel can talk to. Glean is the only one today; another service plugs in
 * by implementing this and adding itself to `providers.ts`.
 */

/** One message in the conversation, oldest first. Tool results go back to the AI as user turns. */
export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  /** Pictures uploaded with this turn (a screenshot a tool took), by the service's file id. */
  fileIds?: string[];
}

/** A picture to pass to the AI: base64 bytes and their type. */
export interface ChatImage {
  name: string;
  mimeType: string;
  data: string;
}

/** Something the person can pick in the model menu: an agent type, a custom agent, a model. */
export interface ChatModel {
  id: string;
  label: string;
  description?: string;
  /** Shown as a group heading in the menu. */
  group: 'modes' | 'agents';
}

export interface ChatSource {
  title: string;
  url: string;
}

export interface ChatReply {
  text: string;
  sources: ChatSource[];
}

export interface ChatEvents {
  /** More of the reply's text, as it arrives. */
  onText?: (delta: string) => void;
  /** What the service says it is doing ("Searching…"), shown until the text starts. */
  onStatus?: (text: string) => void;
}

export interface ChatProvider {
  readonly id: string;
  /** Models and agents the signed-in account can use. */
  models(signal?: AbortSignal): Promise<ChatModel[]>;
  /** Sends the whole conversation and streams the reply to `events`. */
  send(turns: readonly ChatTurn[], modelId: string, events: ChatEvents, signal?: AbortSignal): Promise<ChatReply>;
  /** Uploads pictures for the next turn and returns their ids. Absent when the service takes none. */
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

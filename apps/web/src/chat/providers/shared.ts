import { ChatAuthError, ChatBusyError, retryAfterSeconds, type ChatTransport } from '../provider';

/** One server-sent event: its name (empty when it had none) and its data lines joined. */
export interface SseEvent {
  event: string;
  data: string;
}

/** Splits a server-sent event stream into events; a chunk that ends mid-event waits in `state.buf`. */
export function takeEvents(state: { buf: string }, chunk: string): SseEvent[] {
  state.buf += chunk.replace(/\r\n?/g, '\n');
  const out: SseEvent[] = [];
  let end: number;
  while ((end = state.buf.indexOf('\n\n')) >= 0) {
    const block = state.buf.slice(0, end);
    state.buf = state.buf.slice(end + 2);
    const parsed = parseEvent(block);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** The event left in the buffer when the stream ended without a blank line. */
export function lastEvent(state: { buf: string }): SseEvent | null {
  const rest = state.buf;
  state.buf = '';
  return rest.trim() ? parseEvent(rest) : null;
}

function parseEvent(block: string): SseEvent | null {
  let event = '';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length || event ? { event, data: data.join('\n') } : null;
}

/** What an error body says: `error.message`, `error` or `message`, or the start of the text. */
export function errorDetail(body: string): string {
  try {
    const json = JSON.parse(body) as { error?: unknown; message?: unknown };
    const error = json.error as { message?: unknown } | string | undefined;
    if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
    if (typeof error === 'string') return error;
    if (typeof json.message === 'string') return json.message;
    return '';
  } catch {
    return body.trim().slice(0, 300);
  }
}

/** The error for a failed request: sign in again, busy, or what the service said. */
export function httpError(name: string, status: number, retryAfter: string | null, body: string, busy: readonly number[] = [429]): Error {
  if (status === 401) return new ChatAuthError();
  if (busy.includes(status)) return new ChatBusyError(retryAfterSeconds(retryAfter));
  const detail = errorDetail(body);
  return new Error(detail ? `${name} answered ${status}: ${detail}` : `${name} answered ${status}.`);
}

/** One call whose whole body is wanted: its status, retry-after and text. Network failures throw. */
export async function callText(transport: ChatTransport, call: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; retryAfter: string | null; text: string }> {
  let text = '';
  const result = await transport(call, body, (chunk) => (text += chunk), signal);
  return { ...result, text };
}

/** JSON of an object, or null. */
export function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Tool-call arguments as the service sent them (a JSON string, or an object). */
export function parseArguments(raw: unknown): { arguments: Record<string, unknown>; argumentsError?: string } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { arguments: raw as Record<string, unknown> };
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { arguments: {} };
  const value = parseObject(text);
  return value ? { arguments: value } : { arguments: {}, argumentsError: `the arguments are not a JSON object: ${text.slice(0, 200)}` };
}

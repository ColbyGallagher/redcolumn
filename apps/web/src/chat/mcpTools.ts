import { isDestructiveCommand } from '../desktop/assistant';
import type { ToolHost, ToolOutcome, ToolSpec } from './toolLoop';

/**
 * The local MCP server's tools for the Chat panel: the same list (the compact core plus
 * tool_search and tool_call) and the same handler the desktop MCP server answers AI clients with
 * (apps/desktop/src/assistant/message.ts, a module with no imports). Tools run through the page's
 * assistant dispatcher, so they act on what is open and ask for Allow where the MCP server does.
 */

/** Runs one assistant method (assistantCall, with the app's live documents and confirm). */
export type AssistantRun = (method: string, args: Record<string, unknown>) => Promise<unknown>;

type McpHandler = (line: string, call: (name: string, args: Record<string, unknown>) => Promise<unknown>, version: string, options: { compact: boolean }) => Promise<string | null>;

interface ToolAnnotations {
  readOnlyHint?: boolean;
}

/** The chat's tool host, which also knows each tool's title for describing a call to a person. */
export interface McpToolHost extends ToolHost {
  /** The tool's title from the MCP tool list, once tools() has loaded it. */
  title(name: string): string | undefined;
}

/**
 * Methods whose dispatcher already asks before it changes anything, with its own wording
 * ("Delete 3 markups on Plan.pdf?"). Asking again first would be two prompts for one action.
 */
const ASKS_ITSELF = new Set(['delete_markups', 'delete_match_lines', 'stitch_to_page', 'start_comparison']);

/** True when the person must Allow this call before it runs: the tool changes something and the dispatcher would not ask. */
export function needsApproval(method: string, args: Record<string, unknown>, annotations: ReadonlyMap<string, ToolAnnotations>): boolean {
  const hints = annotations.get(method);
  if (hints?.readOnlyHint === true) return false;
  if (ASKS_ITSELF.has(method)) return false;
  if (method === 'run_command' && typeof args.id === 'string' && isDestructiveCommand(args.id)) return false;
  return true;
}

/** MCP tool content as text for a chat service, which takes no pictures. */
export function contentText(result: unknown, imageNote: string): ToolOutcome {
  const r = (result ?? {}) as { content?: { type?: unknown; text?: unknown; mimeType?: unknown; data?: unknown }[]; isError?: unknown };
  const content = Array.isArray(r.content) ? r.content : [];
  const parts = content.map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : c?.type === 'image' ? imageNote : ''));
  // The pictures themselves too: the chat uploads them where the service takes pictures.
  const images = content.filter((c) => c?.type === 'image' && typeof c.mimeType === 'string' && typeof c.data === 'string').map((c) => ({ mimeType: c.mimeType as string, data: c.data as string }));
  return { ok: r.isError !== true, text: parts.filter(Boolean).join('\n'), ...(images.length ? { images } : {}) };
}

export interface McpToolHostOptions {
  run: AssistantRun;
  /** Asks the person to Allow a change; false when they deny or close the prompt. */
  approve: (method: string, args: Record<string, unknown>, title: string | undefined) => Promise<boolean>;
  /** Loads the MCP message handler. Tests pass it directly; the app imports it on first use. */
  handler?: () => Promise<McpHandler>;
}

/** What a tool says when the person denied it. English: it is read by the AI. */
export const DENIED = 'The person did not allow this. Do not retry it unless they ask.';

/** Said in place of a picture a tool returned; the chat then says whether it is attached (toolLoop.ts). */
export const IMAGE_NOTE = '[A picture was returned here.]';

async function loadHandler(): Promise<McpHandler> {
  const module = await import('../../../desktop/src/assistant/message');
  return module.handleMcpMessage as McpHandler;
}

export function mcpToolHost(options: McpToolHostOptions): McpToolHost {
  let handler: Promise<McpHandler> | null = null;
  let annotations: Map<string, ToolAnnotations> | null = null;
  let titles = new Map<string, string>();
  let id = 0;
  const handle = () => (handler ??= (options.handler ?? loadHandler)());
  const gated = async (method: string, args: Record<string, unknown>) => {
    if (needsApproval(method, args, annotations ?? new Map()) && !(await options.approve(method, args, titles.get(method)))) throw new Error(DENIED);
    return options.run(method, args);
  };
  const rpc = async (method: string, params: unknown) => {
    const line = await (await handle())(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), gated, '0.1.0', { compact: true });
    const reply = JSON.parse(line ?? 'null') as { result?: unknown; error?: { message?: string } } | null;
    if (!reply || reply.error) throw new Error(reply?.error?.message ?? 'The tool list is not available.');
    return reply.result;
  };
  return {
    async tools(): Promise<ToolSpec[]> {
      if (!annotations) {
        // Every tool's hints, so one found with tool_search and run through tool_call is gated too.
        const all = contentText(await rpc('tools/call', { name: 'tool_search', arguments: {} }), '');
        const list = (JSON.parse(all.text) as { tools?: { name: string; title?: string; annotations?: ToolAnnotations }[] }).tools ?? [];
        annotations = new Map(list.map((t) => [t.name, t.annotations ?? {}]));
        titles = new Map(list.filter((t) => typeof t.title === 'string').map((t) => [t.name, t.title!]));
      }
      const listed = (await rpc('tools/list', {})) as { tools?: ToolSpec[] };
      return (listed.tools ?? []).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    },
    async run(name, args) {
      return contentText(await rpc('tools/call', { name, arguments: args }), IMAGE_NOTE);
    },
    title: (name) => titles.get(name),
  };
}

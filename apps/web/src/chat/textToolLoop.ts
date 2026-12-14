import type { ChatImage, ChatProvider, ChatTurn } from './provider';
import { cutResult, DEFAULT_MAX_STEPS, DEFAULT_PICTURES, INTRO, pictureBytes, runTool, schemaError, type LoopOptions, type PictureLimits, type ToolCall, type ToolOutcome, type ToolSpec } from './toolLoop';

/**
 * redcolumn's tools for a chat service that cannot take tool definitions (Glean's Chat API has no
 * such field, and some OpenAI-compatible servers refuse them). This is a workaround, not a
 * protocol: the tools are described in the first message, the AI asks for one with a fenced
 * block, and the app runs it and sends the result back as the next message, until the AI answers
 * without a block or the step limit is reached.
 *
 *     ```redcolumn-tool
 *     {"name": "list_markups", "arguments": {"page": 1}}
 *     ```
 */

/** Tool calls taken from one reply; more is a sign the reply went wrong. */
export const MAX_CALLS_PER_REPLY = 8;

const FENCE = '```';
const TOOL_TAG = 'redcolumn-tool';
const RESULT_TAG = 'redcolumn-result';

export interface ParsedReply {
  /** The reply without its tool blocks: what the person reads. */
  prose: string;
  calls: ToolCall[];
  /** Why a block could not be used. Any of these and none of the calls run. */
  errors: string[];
}

/** Takes the tool blocks out of a reply and checks each against the tools' schemas. */
export function parseReply(text: string, tools: readonly ToolSpec[], maxCalls = MAX_CALLS_PER_REPLY): ParsedReply {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const calls: ToolCall[] = [];
  const errors: string[] = [];
  const open = new RegExp(`${FENCE}[ \\t]*${TOOL_TAG}[^\\n]*\\n`, 'g');
  let prose = '';
  let at = 0;
  let match: RegExpExecArray | null;
  while ((match = open.exec(text))) {
    prose += text.slice(at, match.index);
    const start = match.index + match[0].length;
    const close = text.indexOf(FENCE, start);
    if (close < 0) {
      errors.push(`A ${TOOL_TAG} block was not closed with ${FENCE}.`);
      at = text.length;
      break;
    }
    at = close + FENCE.length;
    open.lastIndex = at;
    const body = text.slice(start, close).trim();
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      errors.push(`A ${TOOL_TAG} block is not valid JSON: ${body.slice(0, 200)}`);
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`A ${TOOL_TAG} block must be a JSON object with "name" and "arguments".`);
      continue;
    }
    const { name, arguments: args = {} } = value as { name?: unknown; arguments?: unknown };
    if (typeof name !== 'string' || !name) {
      errors.push(`A ${TOOL_TAG} block has no "name".`);
      continue;
    }
    const tool = byName.get(name);
    if (!tool) {
      errors.push(`There is no tool called ${name}. Use tool_search to find tools.`);
      continue;
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      errors.push(`The "arguments" of ${name} must be a JSON object.`);
      continue;
    }
    const problem = schemaError(tool.inputSchema, args);
    if (problem) {
      errors.push(`${name}: ${problem}.`);
      continue;
    }
    calls.push({ name, arguments: args as Record<string, unknown> });
  }
  prose += text.slice(at);
  if (!errors.length && calls.length > maxCalls) errors.push(`Ask for at most ${maxCalls} tools in one reply.`);
  // A tag with no fence is an attempt the pattern above did not see.
  if (!calls.length && !errors.length && prose.includes(TOOL_TAG)) errors.push(`Put each tool call in a fenced block that starts with ${FENCE}${TOOL_TAG} on its own line.`);
  return { prose: prose.replace(/\n{3,}/g, '\n\n').trim(), calls, errors };
}

/**
 * Reply text as a person should see it: tool-call and tool-result blocks taken out, including one
 * still arriving (an unclosed block, or the start of its fence at the very end of the text).
 */
export function displayText(text: string): string {
  let out = text.replace(new RegExp(`${FENCE}[ \\t]*redcolumn-(?:tool|result)[^\\n]*\\n[\\s\\S]*?${FENCE}`, 'g'), '');
  const open = out.search(new RegExp(`${FENCE}[ \\t]*redcolumn-(?:tool|result)`));
  if (open >= 0) out = out.slice(0, open);
  for (let k = Math.min(out.length, FENCE.length + RESULT_TAG.length); k > 0; k--) {
    const tail = out.slice(-k);
    // Backticks that would close an open code fence are that fence's end, not a tool block starting.
    const fencesBefore = out.slice(0, -k).split(FENCE).length - 1;
    if (tail.startsWith('`') && fencesBefore % 2 === 0 && (`${FENCE}${TOOL_TAG}`.startsWith(tail) || `${FENCE}${RESULT_TAG}`.startsWith(tail))) {
      out = out.slice(0, -k);
      break;
    }
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** The instructions sent ahead of the person's first message. English: it is read by the AI. */
export function toolPreamble(tools: readonly ToolSpec[], guide = ''): string {
  const lines = tools.map((t) => `### ${t.name}\n${t.description}\nArguments (JSON Schema): ${JSON.stringify(t.inputSchema)}`);
  return [
    INTRO,
    `To use a tool, reply with one or more blocks exactly like this, and write nothing after the last block:`,
    `${FENCE}${TOOL_TAG}\n{"name": "list_open_documents", "arguments": {}}\n${FENCE}`,
    `redcolumn runs them and answers with a ${FENCE}${RESULT_TAG} block for each, then you continue. Only use tool names listed below or found with tool_search, and arguments that match their schema. Tools that change a drawing wait for the person to Allow them; a refusal comes back as an error. When you need no tool, answer normally with no ${TOOL_TAG} block.`,
    ...(guide ? [guide] : []),
    'Tools:',
    ...lines,
    '---',
    'The person says:',
  ].join('\n\n');
}

/** The tool results message sent back to the service. */
export function resultMessage(results: readonly { call: ToolCall; outcome: ToolOutcome }[], maxChars?: number): string {
  return results
    .map(({ call, outcome }) => {
      const text = cutResult(outcome.text, maxChars);
      return `${FENCE}${RESULT_TAG}\n${JSON.stringify({ name: call.name, ok: outcome.ok })}\n${text}\n${FENCE}`;
    })
    .join('\n\n');
}

/** The re-ask after a reply whose tool blocks could not be used. */
export function correctionMessage(errors: readonly string[]): string {
  return `${FENCE}${RESULT_TAG}\n${JSON.stringify({ ok: false })}\nYour tool call could not be used:\n- ${errors.join('\n- ')}\nReply again with corrected ${TOOL_TAG} blocks.\n${FENCE}`;
}

/** The conversation as sent: the instructions go in front of the first user turn. */
export function withPreamble(turns: readonly ChatTurn[], preamble: string): ChatTurn[] {
  const first = turns.findIndex((t) => t.role === 'user');
  return turns.map((t, i) => (i === first ? { role: 'user', text: `${preamble}\n\n${t.text}` } : t));
}

/**
 * The conversation with tool calls and results of a service's own written out as the text loop's
 * blocks, for a server that turned out to refuse tool definitions part way through.
 */
export function flattenTurns(turns: readonly ChatTurn[]): ChatTurn[] {
  return turns.map((turn) => {
    if (turn.toolCalls?.length) {
      const blocks = turn.toolCalls.map((c) => `${FENCE}${TOOL_TAG}\n${JSON.stringify({ name: c.name, arguments: c.arguments })}\n${FENCE}`);
      return { role: turn.role, text: [turn.text, ...blocks].filter(Boolean).join('\n\n') };
    }
    if (turn.toolResults?.length) {
      const results = resultMessage(turn.toolResults.map((r) => ({ call: { name: r.name, arguments: {} }, outcome: { ok: r.ok, text: r.text } })));
      return { role: turn.role, text: [results, turn.text].filter(Boolean).join('\n\n') };
    }
    return turn;
  });
}

/**
 * Sends the person's message and runs the tools the replies ask for. Returns the conversation to
 * send next time (tool results included). A malformed reply is sent back to be corrected, up to
 * `reasks` times in a row (one unless set).
 */
export async function runTextTurn(options: LoopOptions & { quietUser?: boolean }): Promise<ChatTurn[]> {
  const { provider, modelId, host, userText, events = {}, signal } = options;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const tools = await host.tools();
  const preamble = toolPreamble(tools, options.guide);
  // Turns from tool calls of the service's own (before it turned out to refuse them) go as text.
  const turns: ChatTurn[] = [...flattenTurns(options.turns), { role: 'user', text: userText }];
  if (!options.quietUser) events.onEntry?.({ kind: 'user', text: userText });
  const reasks = options.reasks ?? 1;
  let reasked = 0;
  let steps = 0;
  for (;;) {
    signal?.throwIfAborted();
    events.onReplyStart?.();
    const reply = await provider.send(withPreamble(turns, preamble), modelId, { onText: events.onText, onStatus: events.onStatus }, signal);
    turns.push({ role: 'assistant', text: reply.text });
    const parsed = parseReply(reply.text, tools, options.maxCallsPerReply);
    if (parsed.prose || (!parsed.calls.length && !parsed.errors.length)) events.onEntry?.({ kind: 'assistant', text: parsed.prose, sources: reply.sources });
    if (parsed.errors.length) {
      if (reasked >= reasks) {
        events.onEntry?.({ kind: 'notice', code: 'badToolCall', detail: parsed.errors.join(' ') });
        return turns;
      }
      reasked++;
      turns.push({ role: 'user', text: correctionMessage(parsed.errors) });
      continue;
    }
    if (!parsed.calls.length) return turns;
    reasked = 0;
    if (steps >= maxSteps) {
      events.onEntry?.({ kind: 'notice', code: 'stepLimit', detail: String(maxSteps) });
      return turns;
    }
    steps++;
    const results: { call: ToolCall; outcome: ToolOutcome }[] = [];
    for (const call of parsed.calls) {
      signal?.throwIfAborted();
      events.onToolStart?.(call);
      const outcome = await runTool(host, call, signal);
      results.push({ call, outcome });
      events.onEntry?.({ kind: 'tool', name: call.name, arguments: call.arguments, ok: outcome.ok, text: outcome.text });
    }
    const { fileIds, note } = await passPictures(provider, results, signal, options.pictures);
    turns.push({ role: 'user', text: resultMessage(results, options.maxResultChars) + note, ...(fileIds.length ? { fileIds } : {}) });
  }
}

/**
 * Uploads the pictures tools returned, for the results message to carry. Glean's Chat API takes
 * pictures only as uploaded files named by the message (uploadchatfiles, then uploadedFileIds).
 * When the service takes none, or refuses them, the AI is told and works from the text instead.
 */
export async function passPictures(provider: ChatProvider, results: readonly { call: ToolCall; outcome: ToolOutcome }[], signal?: AbortSignal, limits: PictureLimits = DEFAULT_PICTURES): Promise<{ fileIds: string[]; note: string }> {
  const all: ChatImage[] = results.flatMap(({ call, outcome }, i) =>
    (outcome.images ?? []).map((img, k) => ({ name: `${call.name}-${i + 1}-${k + 1}.${img.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`, mimeType: img.mimeType, data: img.data })),
  );
  if (!all.length) return { fileIds: [], note: '' };
  const images = all.filter((img) => pictureBytes(img) <= limits.maxBytes).slice(0, limits.count);
  if (!images.length) return { fileIds: [], note: '\n\n[The pictures were not passed on (Preferences limit the number and size of pictures sent). Use the text in the results.]' };
  if (!provider.upload) return { fileIds: [], note: '\n\n[The pictures could not be passed on: this chat service takes no pictures. Use the text in the results.]' };
  try {
    const fileIds = (await provider.upload(images, signal)).slice(0, images.length);
    return { fileIds, note: `\n\n[${fileIds.length === 1 ? 'The picture is' : 'The pictures are'} attached to this message.]` };
  } catch (err) {
    signal?.throwIfAborted();
    return { fileIds: [], note: `\n\n[The pictures could not be passed on (${err instanceof Error ? err.message : 'upload failed'}). Use the text in the results.]` };
  }
}

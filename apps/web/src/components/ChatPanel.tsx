import { msg } from '@nb/i18n';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { chatNeedsConfirm, type ChatConfirmPolicy } from '../chat/chatPolicy';
import { evaluateCells, formatValue } from '../chat/equations';
import type { ChatConnector } from '../chat/connector';
import type { ChatHost } from '../chat/host';
import type { LinkTarget } from '../chat/linkify';
import { mcpToolHost } from '../chat/mcpTools';
import { mentionContext, type Mentionable } from '../chat/mentions';
import { composeChanges, diffSnapshots, revertChanges, snapshot, type MarkupChange, type RevertReport, type Snapshot } from '../chat/messageUndo';
import { ChatAuthError, ChatBusyError, type ChatModel, type ChatTurn } from '../chat/provider';
import { loadConnectors } from '../chat/registry';
import { sheetCells } from '../chat/sheet';
import { displayText, runChatTurn, type ChatEntry, type ToolCall } from '../chat/toolLoop';
import { checkpointNow, setAssistantWorking } from '../chat/useAutoCheckpoints';
import { settings } from '../settings/settings';
import { describeToolCall, keyValues, MAX_DETAILS, type ActionText } from '../desktop/actionText';
import { desktop, type ChatAccount } from '../desktop/host';
import { SparkIcon } from './chat/ChatPane';
import { Composer } from './chat/Composer';
import { MessageBody, MessageEnvContext, UserBody, type MessageEnv } from './chat/MessageBody';
import { remember, remembered, SignInForm } from './chat/SignIn';

/** Runs one assistant tool; `confirm` is how the tool's own question ("Delete 3 markups?") is asked. */
export type ChatRun = (method: string, args: Record<string, unknown>, confirm: (message: string) => Promise<boolean>) => Promise<unknown>;

interface Props {
  run: ChatRun;
  host: ChatHost;
  /** A command's menu label, for describing run_command. */
  commandLabel?: (id: string) => string | undefined;
  /** When the chat asks first (chatPolicy.ts). */
  policy?: ChatConfirmPolicy;
}

type Describe = (name: string, args: Record<string, unknown>) => ActionText;

/** The service last signed in to, tried first next time. */
const PROVIDER_KEY = 'redcolumn.chat.provider';
const modelKey = (provider: string) => `redcolumn.chat.model.${provider}`;
const FOLLOW_KEY = 'redcolumn.chat.follow';

/**
 * How this chat shows answers, for the AI. English: it is read by the AI. Sent ahead of the tools.
 */
const GUIDE = [
  'How this chat works:',
  '- Write Markdown. Name places as "page 12", "pages 3-5", "sheet A-201" and markups as "markup #7" (their number): the chat turns these into links the person clicks.',
  '- Changes you make (placing, changing or deleting markups) happen at once, show live, and the person can undo all of one reply with one click. Saving, closing or exporting files, and changing pages, ask the person first.',
  '- Use go_to and highlight to show the person what you mean; use screenshot_view when they say "this", "here" or ask what they are looking at.',
  '- For numbers the person may want to adjust, write live equations in a ```calc block, one per line (a name may not be a function name), like `total = area(subject:"5/8 GWB") * 1.1` then `waste = total * 0.08`. Quantity functions: area, length, perimeter, wallArea, volume, count, markups, cost, each with filters such as subject:"...", layer:"...", label:"...", page:"1-3", status:"...". Also sum, min, max, round, ceil, floor, abs, sqrt. They update as the markups change, and the person can edit them.',
].join('\n');

function errorText(err: unknown, name: string): string {
  if (err instanceof ChatAuthError) return msg('{name} asked to sign in again.', { name });
  if (err instanceof ChatBusyError) return err.retryAfterSeconds ? msg('{name} is busy. Try again in {seconds} s.', { name, seconds: err.retryAfterSeconds }) : msg('{name} is busy. Try again in a moment.', { name });
  return err instanceof Error && err.message ? err.message : msg('{name} could not answer.', { name });
}

/**
 * The chat, for whichever service is signed in (Claude, ChatGPT, an OpenAI-compatible server, or
 * one registered from its own folder): the sign-in, or the conversation. The tools, their
 * dispatcher and the chat's policy are the same for every service.
 */
export function ChatPanel({ run, host, commandLabel, policy }: Props) {
  const [connectors, setConnectors] = useState<ChatConnector[] | null>(null);
  const [active, setActive] = useState<{ connector: ChatConnector; account: ChatAccount | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const list = await loadConnectors({ desktop: desktop()?.chat ?? null });
      // The service used last first, then any other already signed in.
      const last = remembered(PROVIDER_KEY);
      const order = [...list.filter((c) => c.id === last), ...list.filter((c) => c.id !== last)];
      let found: { connector: ChatConnector; account: ChatAccount | null } | null = null;
      for (const connector of order) {
        const account = await connector.account().catch(() => null);
        if (account) {
          found = { connector, account };
          break;
        }
      }
      if (!live) return;
      setConnectors(list);
      setActive(found ?? (order[0] ? { connector: order[0], account: null } : null));
    })();
    return () => {
      live = false;
    };
  }, []);
  if (!connectors || !active) return <div className="chat-panel" />;
  if (!active.account)
    return (
      <SignInForm
        connectors={connectors}
        connector={active.connector}
        onPick={(connector) => {
          setError(null);
          setActive({ connector, account: null });
        }}
        error={error}
        onError={setError}
        onSignedIn={(account) => {
          setError(null);
          remember(PROVIDER_KEY, active.connector.id);
          setActive({ connector: active.connector, account });
        }}
      />
    );
  return (
    <Conversation
      key={active.connector.id}
      connector={active.connector}
      account={active.account}
      run={run}
      host={host}
      commandLabel={commandLabel}
      policy={policy ?? 'undoable'}
      onSignedOut={(why) => {
        setError(why);
        setActive({ connector: active.connector, account: null });
      }}
    />
  );
}

/** One row of the conversation, and the message (turn) it belongs to. */
interface Row {
  entry: ChatEntry;
  turn: number;
  /** A person's message: the mentions picked for it, shown as chips. */
  mentions?: Mentionable[];
}

/** What one message of the person's led the assistant to change, and whether it is undone. */
interface TurnEdits {
  docs: Map<string, MarkupChange[]>;
  undone: boolean;
  report: RevertReport | null;
  busy?: boolean;
}

/** A question the chat asks inline, for an action that cannot be undone in the app. */
interface Pending {
  action: ActionText;
  resolve: (ok: boolean) => void;
}

function Conversation({ connector, account, run, host, commandLabel, policy, onSignedOut }: { connector: ChatConnector; account: ChatAccount; run: ChatRun; host: ChatHost; commandLabel: Props['commandLabel']; policy: ChatConfirmPolicy; onSignedOut: (why: string | null) => void }) {
  const provider = useMemo(() => connector.provider(account), [connector, account]);
  const name = connector.name;
  const [pending, setPending] = useState<Pending | null>(null);
  const [follow, setFollow] = useState(() => remembered(FOLLOW_KEY) !== '0');
  const followRef = useRef(follow);
  followRef.current = follow;
  /** The tool running now, so the dispatcher's own question can be judged by the chat's rule. */
  const current = useRef<ToolCall | null>(null);
  const turnEdits = useRef<Map<string, MarkupChange[]> | null>(null);
  const ask = useCallback(
    (action: ActionText) =>
      new Promise<boolean>((resolve) => {
        setPending({
          action,
          resolve: (ok) => {
            setPending(null);
            resolve(ok);
          },
        });
      }),
    [],
  );
  const tools = useMemo(() => {
    const host2 = mcpToolHost({
      // Every tool's edits are recorded, for the message's Undo, and shown as they land.
      run: async (method, args) => {
        const before = new Map<string, Snapshot>(host.documents().map((d) => [d.id, snapshot(d.store)]));
        try {
          return await run(method, args, async (message) => {
            const call = current.current;
            if (!chatNeedsConfirm(call?.name ?? method, call?.arguments ?? args, false, policy)) return true;
            return ask({ summary: message, details: [] });
          });
        } finally {
          for (const d of host.documents()) {
            const was = before.get(d.id);
            if (!was) continue;
            const changes = diffSnapshots(was, snapshot(d.store));
            if (!changes.length) continue;
            const edits = (turnEdits.current ??= new Map());
            edits.set(d.id, composeChanges(edits.get(d.id) ?? [], changes));
            host.showEdits(d.id, changes, followRef.current);
          }
        }
      },
      // Called for tools that are not read-only. Undoable ones run at once; the rest ask inline.
      approve: (method, args, title) => (chatNeedsConfirm(method, args, false, policy) ? ask(describeToolCall(method, args, { commandLabel, toolTitle: () => title })) : Promise.resolve(true)),
    });
    return host2;
  }, [run, host, policy, ask, commandLabel]);
  const describe: Describe = (name, args) => describeToolCall(name, args, { commandLabel, toolTitle: (n) => tools.title(n) });
  const [models, setModels] = useState<ChatModel[]>([]);
  const [modelId, setModelId] = useState(() => remembered(modelKey(connector.id)) || connector.defaultModel(account));
  const [rows, setRows] = useState<Row[]>([]);
  const [edits, setEdits] = useState<Map<number, TurnEdits>>(new Map());
  const [streaming, setStreaming] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState<ToolCall | null>(null);
  const [draft, setDraft] = useState('');
  const [picked, setPicked] = useState<Mentionable[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [cellEdits, setCellEdits] = useState<Map<string, string>>(new Map());
  const [notes, setNotes] = useState<string[]>([]);
  const turns = useRef<ChatTurn[]>([]);
  const turnNo = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  // Links and equations follow the documents: re-render as markups change.
  const docsVersion = useSyncExternalStore(
    host.subscribe,
    useMemo(() => {
      let n = 0;
      let last: unknown[] = [];
      return () => {
        const now = host.documents().flatMap((d) => [d.id, d.pageIndex, d.store.all()]);
        if (now.length !== last.length || now.some((x, i) => x !== last[i])) {
          n++;
          last = now;
        }
        return n;
      };
    }, [host]),
  );

  useEffect(() => {
    const controller = new AbortController();
    provider.models(controller.signal).then(
      (list) => {
        setModels(list);
        // A model that is gone (or none picked yet): the service's default where it is listed, else the first.
        setModelId((id) => (list.some((m) => m.id === id) || !list.length ? id : (list.find((m) => m.id === connector.defaultModel(account)) ?? list[0]!).id));
      },
      (err: unknown) => {
        if (err instanceof ChatAuthError) onSignedOut(errorText(err, name));
      },
    );
    return () => controller.abort();
  }, [provider]);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    const list = listRef.current;
    if (list && stick.current) list.scrollTop = list.scrollHeight;
  }, [rows, streaming, running, status, pending, edits]);

  // The live sheet: every equation in the conversation, evaluated against the markups now.
  const messages = rows.filter((r) => r.entry.kind === 'user' || r.entry.kind === 'assistant').map((r) => r.entry as { kind: 'user' | 'assistant'; text: string });
  const sheet = useMemo(() => sheetCells(messages.map((m) => ({ role: m.kind, text: m.kind === 'assistant' ? displayText(m.text) : m.text })), cellEdits), [rows, cellEdits]);
  const values = useMemo(() => evaluateCells(sheet.cells, { total: host.quantity }), [sheet, docsVersion]);
  const active = host.documents().find((d) => d.active) ?? null;
  const env: MessageEnv = {
    links: { pageCount: active?.pageCount ?? 0, pageLabels: active?.pageLabels ?? [], sheets: active?.sheets ?? [], markups: active ? active.store.all().map((m) => ({ id: m.id, ...(m.seq !== undefined ? { seq: m.seq } : {}) })) : [] },
    go: (target: LinkTarget) => active && host.go(active.id, target),
    values,
    source: (id, original) => cellEdits.get(id) ?? original,
    edit: (id, source) => setCellEdits((m) => new Map(m).set(id, source)),
  };

  /** What the AI is told with the message: where the person is, what they mentioned, what they undid, the live values. */
  const contextFor = (text: string): string => {
    const parts: string[] = [];
    if (active) parts.push(`[The person is looking at ${active.name}, page ${active.pageIndex + 1}${active.sheets[active.pageIndex] ? ` (sheet ${active.sheets[active.pageIndex]})` : ''}.]`);
    const mentioned = mentionContext(text, picked);
    if (mentioned) parts.push(mentioned);
    parts.push(...notes);
    const live = sheet.cells
      .map((c) => ({ c, v: values.get(c.id) }))
      .filter(({ v }) => v?.name)
      .map(({ v }) => `${v!.name} = ${formatValue(v!)}`);
    if (live.length) parts.push(`[Live values of the equations now: ${[...new Set(live)].join('; ')}]`);
    return parts.join('\n');
  };

  const busy = sending;
  const send = async (textIn?: string) => {
    const text = (textIn ?? draft).trim();
    if (!text || abort.current) return;
    const controller = new AbortController();
    abort.current = controller;
    const turn = ++turnNo.current;
    const context = contextFor(text);
    setSending(true);
    setDraft('');
    setPicked((p) => p.filter((item) => text.includes(`@${item.label}`)));
    setNotes([]);
    setError(null);
    setStreaming('');
    stick.current = true;
    turnEdits.current = null;
    setAssistantWorking(true);
    setRows((list) => [...list, { entry: { kind: 'user', text }, turn, mentions: picked.filter((item) => text.includes(`@${item.label}`)) }]);
    try {
      const prefs = settings.get();
      turns.current = await runChatTurn({
        maxSteps: prefs.chatMaxToolRounds,
        reasks: prefs.chatReasks,
        maxCallsPerReply: prefs.chatMaxCallsPerReply,
        maxResultChars: prefs.chatMaxResultChars,
        pictures: { count: prefs.chatPicturesPerMessage, maxBytes: prefs.chatPictureMaxMb * 1024 * 1024 },
        provider,
        modelId,
        host: tools,
        turns: turns.current,
        userText: context ? `${text}\n\n${context}` : text,
        guide: GUIDE,
        signal: controller.signal,
        events: {
          onReplyStart: () => {
            setStreaming('');
            setStatus(null);
          },
          onText: (delta) => {
            setStatus(null);
            setStreaming((s) => (s ?? '') + delta);
          },
          onStatus: setStatus,
          onToolStart: (call) => {
            current.current = call;
            setRunning(call);
          },
          onEntry: (entry) => {
            if (entry.kind === 'user') return;
            if (entry.kind === 'assistant') setStreaming(null);
            if (entry.kind === 'tool') {
              current.current = null;
              setRunning(null);
            }
            setRows((list) => [...list, { entry, turn }]);
          },
        },
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        if (err instanceof ChatAuthError) onSignedOut(errorText(err, name));
        else setError(errorText(err, name));
      }
    } finally {
      if (abort.current === controller) {
        abort.current = null;
        setSending(false);
      }
      setAssistantWorking(false);
      const made = turnEdits.current as Map<string, MarkupChange[]> | null;
      turnEdits.current = null;
      if (made?.size) {
        setEdits((m) => new Map(m).set(turn, { docs: made, undone: false, report: null }));
        for (const d of host.documents()) if (made.has(d.id)) void checkpointNow(d.key, d.store.all(), 'assistant', text.length > 80 ? `${text.slice(0, 79)}…` : text);
      }
      setStreaming(null);
      setStatus(null);
      setRunning(null);
      current.current = null;
    }
  };
  const stop = () => {
    abort.current?.abort();
    abort.current = null;
    pending?.resolve(false);
    setSending(false);
    setStreaming(null);
  };
  const clear = () => {
    stop();
    turns.current = [];
    setRows([]);
    setEdits(new Map());
    setCellEdits(new Map());
    setNotes([]);
    setError(null);
  };
  /** Undoes or redoes exactly one message's edits (messageUndo.ts), leaving later edits alone. */
  const revert = (turn: number, direction: 'undo' | 'redo') => {
    const t = edits.get(turn);
    if (!t) return;
    const docs = host.documents();
    let report: RevertReport = { applied: 0, skipped: [] };
    for (const [id, changes] of t.docs) {
      const d = docs.find((x) => x.id === id);
      if (!d) {
        report.skipped.push(...changes.map((c) => ({ id: c.id, reason: 'gone' as const })));
        continue;
      }
      try {
        const r = revertChanges(d.store, changes, direction);
        report = { applied: report.applied + r.applied, skipped: [...report.skipped, ...r.skipped] };
        host.showEdits(id, changes.map((c) => (direction === 'undo' ? { before: c.after, after: c.before } : c)), followRef.current);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
    setEdits((m) => new Map(m).set(turn, { ...t, undone: direction === 'undo', report }));
    // The AI hears about it with the next message, so it does not build on what is gone.
    setNotes((n) => [...n, direction === 'undo' ? '[The person undid the changes from one of your earlier replies.]' : '[The person redid the changes from one of your earlier replies.]']);
  };
  const groups = connector.groups();
  const model = models.find((m) => m.id === modelId);
  const lastRowOfTurn = new Map<number, number>();
  rows.forEach((r, i) => lastRowOfTurn.set(r.turn, i));
  let messageIndex = -1;
  const streamingText = streaming !== null ? displayText(streaming) : '';
  const suggestions = [msg('What am I looking at?'), msg('Summarize this sheet'), msg('Count the doors on this page'), msg('Total the wall areas by layer')];

  return (
    <MessageEnvContext.Provider value={env}>
      <div className="chat-panel chat-convo">
        <div className="chat-bar">
          <select
            className="chat-model"
            aria-label={msg('Model')}
            value={model ? modelId : ''}
            title={model?.description ?? ''}
            onChange={(e) => {
              setModelId(e.target.value);
              remember(modelKey(connector.id), e.target.value);
            }}
          >
            {!model && <option value="">{models.length ? msg('Choose a model') : msg('Loading…')}</option>}
            {groups.map(({ key, label }) => {
              const options = models.filter((m) => m.group === key);
              return options.length ? (
                <optgroup key={key} label={label}>
                  {options.map((m) => (
                    <option key={m.id} value={m.id} title={m.description ?? ''}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              ) : null;
            })}
          </select>
          <button
            type="button"
            className={`chat-icon-btn${follow ? ' on' : ''}`}
            aria-pressed={follow}
            aria-label={msg('Follow Edits')}
            title={follow ? msg('Following: the view goes to each change the assistant makes. Click to stay put.') : msg('Not following: click to have the view go to each change the assistant makes.')}
            onClick={() => {
              setFollow(!follow);
              remember(FOLLOW_KEY, follow ? '0' : '1');
            }}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <circle cx="8" cy="8" r="2.2" fill="currentColor" />
              <path fill="none" stroke="currentColor" strokeWidth="1.3" d="M8 1.5v2.5M8 12v2.5M1.5 8H4M12 8h2.5" />
              <circle cx="8" cy="8" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
            </svg>
          </button>
          <button type="button" className="chat-icon-btn" onClick={clear} disabled={!rows.length && !busy} aria-label={msg('New Chat')} title={msg('New Chat')}>
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <path fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" d="M2 3h8M2 3v9h3v2.5L8 12h6V7M12.5 1.5v5M10 4h5" />
            </svg>
          </button>
          <button
            type="button"
            className="chat-icon-btn"
            aria-label={msg('Sign Out')}
            title={msg('Sign out of {address}', { address: account.address })}
            onClick={() => {
              stop();
              void connector.signOut().then(() => onSignedOut(null));
            }}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <path fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" d="M6 2.5H3v11h3M10 5l3 3-3 3M13 8H6" />
            </svg>
          </button>
        </div>
        <div
          className="chat-list"
          ref={listRef}
          role="log"
          aria-live="polite"
          aria-label={msg('Conversation')}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {!rows.length && !busy && (
            <div className="chat-welcome">
              <div className="chat-welcome-mark" aria-hidden="true">
                <SparkIcon size={20} />
              </div>
              <p className="chat-welcome-title">{msg('How can I help with these drawings?')}</p>
              <p className="chat-welcome-text">{msg('I can read the pages, measure, mark up and total quantities. Type @ to point me at a document, sheet or picture.')}</p>
              <div className="chat-suggestions">
                {suggestions.map((s) => (
                  <button key={s} type="button" className="chat-suggestion" onClick={() => void send(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {rows.map((row, i) => {
            const isMessage = row.entry.kind === 'user' || row.entry.kind === 'assistant';
            if (isMessage) messageIndex++;
            const mi = messageIndex;
            const t = edits.get(row.turn);
            return (
              <div key={i} className="chat-row">
                <Entry entry={row.entry} name={name} describe={describe} row={mi} spans={isMessage ? (sheet.spans.get(mi) ?? []) : []} mentions={row.mentions} />
                {t && lastRowOfTurn.get(row.turn) === i && <EditsBar edits={t} documents={host.documents()} onUndo={() => revert(row.turn, 'undo')} onRedo={() => revert(row.turn, 'redo')} />}
              </div>
            );
          })}
          {busy && streamingText !== '' && !running && (
            <div className="chat-msg assistant streaming">
              <MessageBody text={streamingText} row={-1} spans={[]} />
              <span className="chat-caret" aria-hidden="true" />
            </div>
          )}
          {busy && !pending && (running || streamingText === '') && <Thinking label={running ? `${describe(running.name, running.arguments).summary}…` : msg('Thinking')} detail={running ? null : status} tool={!!running} />}
          {pending && <ConfirmCard pending={pending} />}
          {error && (
            <p className="chat-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <Composer
          value={draft}
          onChange={setDraft}
          picked={picked}
          onPick={(item) => setPicked((p) => (p.some((x) => x.key === item.key) ? p : [...p, item]))}
          options={host.mentionables}
          busy={busy}
          onSend={() => void send()}
          onStop={stop}
          placeholder={msg('Ask about the drawings, or tell me what to mark up')}
        />
      </div>
    </MessageEnvContext.Provider>
  );
}

/** Waiting for the AI: a shimmering line, with what a running tool is doing. */
function Thinking({ label, detail, tool }: { label: string; detail: string | null; tool: boolean }) {
  return (
    <div className={`chat-thinking${tool ? ' tool' : ''}`} role="status" data-testid="chat-thinking">
      <span className="chat-thinking-orb" aria-hidden="true">
        <SparkIcon size={12} />
      </span>
      <span className="chat-thinking-text">
        <span className="chat-shimmer">{label}</span>
        {!tool && (
          <span className="chat-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        )}
        {detail && <span className="chat-thinking-detail">{detail}</span>}
      </span>
    </div>
  );
}

/** Allow or Deny, inside the chat, for an action that cannot be undone in the app. */
function ConfirmCard({ pending }: { pending: Pending }) {
  return (
    <div className="chat-confirm" role="group" aria-label={msg('The assistant asks')}>
      <p className="chat-confirm-title">{pending.action.summary}</p>
      {pending.action.details.length > 0 && (
        <ul className="chat-tool-lines">
          {pending.action.details.slice(0, MAX_DETAILS).map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      )}
      <p className="chat-confirm-note">{msg('This cannot be undone from the chat.')}</p>
      <div className="chat-confirm-actions">
        <button type="button" className="chat-pill" onClick={() => pending.resolve(false)}>
          {msg('Deny')}
        </button>
        <button type="button" className="chat-pill primary" autoFocus onClick={() => pending.resolve(true)}>
          {msg('Allow')}
        </button>
      </div>
    </div>
  );
}

/** Under a message that changed the document: what changed, and Undo / Redo for just that. */
function EditsBar({ edits, documents, onUndo, onRedo }: { edits: TurnEdits; documents: readonly { id: string; name: string }[]; onUndo: () => void; onRedo: () => void }) {
  const all = [...edits.docs.values()].flat();
  const added = all.filter((c) => !c.before).length;
  const removed = all.filter((c) => !c.after).length;
  const changed = all.length - added - removed;
  const names = [...edits.docs.keys()].map((id) => documents.find((d) => d.id === id)?.name).filter(Boolean);
  const parts = [added ? msg('{count} added', { count: added }) : '', changed ? msg('{count} changed', { count: changed }) : '', removed ? msg('{count} deleted', { count: removed }) : ''].filter(Boolean).join(' · ');
  const kept = edits.report?.skipped.filter((s) => s.reason === 'changedSince' || s.reason === 'locked').length ?? 0;
  const gone = edits.report?.skipped.filter((s) => s.reason === 'gone' || s.reason === 'exists').length ?? 0;
  return (
    <div className={`chat-edits${edits.undone ? ' undone' : ''}`} data-testid="chat-edits">
      <span className="chat-edits-icon" aria-hidden="true">
        {edits.undone ? '↶' : '✓'}
      </span>
      <span className="chat-edits-text">
        {edits.undone ? msg('Undone: {parts}', { parts }) : msg('Markups {parts}', { parts })}
        {names.length > 0 && <span className="chat-edits-doc">{names.join(', ')}</span>}
        {kept > 0 && <span className="chat-edits-note">{msg('{count, plural, one {# markup kept your later edits} other {# markups kept your later edits}}', { count: kept })}</span>}
        {gone > 0 && <span className="chat-edits-note">{msg('{count, plural, one {# markup was already gone} other {# markups were already gone}}', { count: gone })}</span>}
      </span>
      {edits.undone ? (
        <button type="button" className="chat-pill" onClick={onRedo}>
          {msg('Redo')}
        </button>
      ) : (
        <button type="button" className="chat-pill primary" onClick={onUndo} title={msg('Undo only what this message changed. Your own later edits stay.')}>
          {msg('Undo Changes')}
        </button>
      )}
    </div>
  );
}

/** A tool result as lines a person can read: an object's fields as "key: value", or the text. */
function resultLines(text: string): string[] {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return keyValues(value as Record<string, unknown>);
  } catch {
    // Not JSON: plain text from the tool.
  }
  return [text.length > 600 ? `${text.slice(0, 600)}…` : text];
}

/** One tool call: a one-line summary, with what was asked (and what came back) folded away. */
function ToolRow({ action, args, result, ok, className }: { action: ActionText; args: Record<string, unknown>; result?: string; ok?: boolean; className: string }) {
  const asked = action.details.length ? action.details : keyValues(args);
  const summary = ok ? action.summary : msg('Not done: {action}', { action: action.summary });
  return (
    <details className={`chat-tool ${className}`}>
      <summary>{summary}</summary>
      {asked.length > 0 && (
        <ul className="chat-tool-lines">
          {asked.slice(0, MAX_DETAILS).map((line, i) => (
            <li key={i}>{line}</li>
          ))}
          {asked.length > MAX_DETAILS && <li>{msg('and {count} more', { count: asked.length - MAX_DETAILS })}</li>}
        </ul>
      )}
      {result !== undefined && (
        <ul className="chat-tool-lines result" aria-label={msg('Result')}>
          {resultLines(result)
            .slice(0, MAX_DETAILS)
            .map((line, i) => (
              <li key={i}>{line}</li>
            ))}
        </ul>
      )}
    </details>
  );
}

function Entry({ entry, name, describe, row, spans, mentions }: { entry: ChatEntry; name: string; describe: Describe; row: number; spans: Parameters<typeof MessageBody>[0]['spans']; mentions?: Mentionable[] }) {
  switch (entry.kind) {
    case 'user':
      return (
        <div className="chat-msg user">
          <UserBody text={entry.text} row={row} spans={spans} mentions={mentions} />
        </div>
      );
    case 'assistant': {
      const text = displayText(entry.text);
      if (!text && !entry.sources.length) return null;
      return (
        <div className="chat-msg assistant">
          {text && (
            <div className="chat-text">
              <MessageBody text={text} row={row} spans={spans} />
            </div>
          )}
          {entry.sources.length > 0 && (
            <ul className="chat-sources" aria-label={msg('Sources')}>
              {entry.sources.map((s) => (
                <li key={s.url}>
                  <a className="chat-source" href={s.url} target="_blank" rel="noreferrer noopener" title={s.url}>
                    {s.title}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      );
    }
    case 'tool':
      return <ToolRow className={entry.ok ? 'ok' : 'failed'} action={describe(entry.name, entry.arguments)} args={entry.arguments} result={entry.text} ok={entry.ok} />;
    case 'notice':
      return <p className="chat-status warn">{entry.code === 'stepLimit' ? msg('Stopped after {count} rounds of tools. Send another message to let {name} continue.', { count: Number(entry.detail), name }) : msg('{name} asked for a tool in a form redcolumn could not read, twice, so nothing ran: {detail}', { detail: entry.detail, name })}</p>;
  }
}

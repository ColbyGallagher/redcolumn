import { msg } from '@nb/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { GleanProvider, type GleanAgentType } from '../chat/glean';
import { mcpToolHost, type AssistantRun } from '../chat/mcpTools';
import { ChatAuthError, ChatBusyError, type ChatModel, type ChatTurn } from '../chat/provider';
import type { GleanSignIn } from '../chat/session';
import { displayText, runChatTurn, type ChatEntry, type ToolCall } from '../chat/toolLoop';
import { describeToolCall, keyValues, MAX_DETAILS, type ActionText } from '../desktop/actionText';
import type { GleanAccount } from '../desktop/host';

interface Props {
  signIn: GleanSignIn;
  /** Runs one assistant tool on what is open (the local MCP server's dispatcher). */
  run: AssistantRun;
  /** Asks the person to Allow a tool that changes something. */
  approve: (tool: string, args: Record<string, unknown>, title: string | undefined) => Promise<boolean>;
  /** A command's menu label, for describing run_command. */
  commandLabel?: (id: string) => string | undefined;
}

type Describe = (name: string, args: Record<string, unknown>) => ActionText;

const INSTANCE_KEY = 'redcolumn.chat.gleanInstance';
const MODEL_KEY = 'redcolumn.chat.gleanModel';

function remembered(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: the choice is not kept.
  }
}

const agentTypeLabel = (type: GleanAgentType): { label: string; description: string } => {
  switch (type) {
    case 'AUTO':
      return { label: msg('Auto'), description: msg('Glean picks fast or thorough for each question.') };
    case 'FAST':
      return { label: msg('Fast'), description: msg('Answers quickly; may be less thorough.') };
    case 'ADVANCED':
      return { label: msg('Thinking'), description: msg('Thinks longer for better answers.') };
    case 'DEFAULT':
      return { label: msg('Company knowledge (older)'), description: msg('Glean’s older assistant, with your company’s knowledge.') };
    case 'GPT':
      return { label: msg('Model only (older)'), description: msg('The language model alone, without company search.') };
    case 'UNIVERSAL':
      return { label: msg('Company and web (older)'), description: msg('Glean’s older assistant, with company and web knowledge.') };
  }
};

function errorText(err: unknown): string {
  if (err instanceof ChatAuthError) return msg('Glean asked to sign in again.');
  if (err instanceof ChatBusyError) return err.retryAfterSeconds ? msg('Glean is busy. Try again in {seconds} s.', { seconds: err.retryAfterSeconds }) : msg('Glean is busy. Try again in a moment.');
  return err instanceof Error && err.message ? err.message : msg('Glean could not answer.');
}

/** Glean, signed in or not: the sign-in form, or the conversation with its model menu. */
export function ChatPanel({ signIn, run, approve, commandLabel }: Props) {
  const [account, setAccount] = useState<GleanAccount | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    signIn.account().then(
      (a) => live && setAccount(a),
      () => live && setAccount(null),
    );
    return () => {
      live = false;
    };
  }, [signIn]);
  if (account === undefined) return <div className="chat-panel" />;
  if (!account)
    return (
      <SignInForm
        signIn={signIn}
        error={error}
        onError={setError}
        onSignedIn={(a) => {
          setError(null);
          setAccount(a);
        }}
      />
    );
  return (
    <Conversation
      signIn={signIn}
      account={account}
      run={run}
      approve={approve}
      commandLabel={commandLabel}
      onSignedOut={(why) => {
        setError(why);
        setAccount(null);
      }}
    />
  );
}

function SignInForm({ signIn, error, onError, onSignedIn }: { signIn: GleanSignIn; error: string | null; onError: (text: string | null) => void; onSignedIn: (a: GleanAccount) => void }) {
  const [instance, setInstance] = useState(() => remembered(INSTANCE_KEY));
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async (how: 'browser' | 'token') => {
    setBusy(true);
    onError(null);
    try {
      const account = how === 'browser' ? await signIn.signIn(instance) : await signIn.useToken(instance, token);
      remember(INSTANCE_KEY, instance.trim());
      setToken('');
      onSignedIn(account);
    } catch (err) {
      onError(err instanceof Error && err.message ? err.message : msg('Sign-in did not finish.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="chat-panel chat-signin">
      <h3 className="panel-subhead">{msg('Chat with Glean')}</h3>
      <p className="chat-intro">{msg('Sign in to your company’s Glean. Glean can then read and mark up the open drawings with the same tools as the MCP server; changes wait for you to Allow them.')}</p>
      <label className="field">
        <span>{msg('Glean instance')}</span>
        <input type="text" value={instance} placeholder={msg('your-company, or its Glean address')} onChange={(e) => setInstance(e.target.value)} disabled={busy} spellCheck={false} />
      </label>
      {signIn.canBrowse && (
        <button type="button" className="btn primary" disabled={busy || !instance.trim()} onClick={() => void go('browser')}>
          {msg('Sign in with Glean')}
        </button>
      )}
      <form
        className="chat-token"
        onSubmit={(e) => {
          e.preventDefault();
          void go('token');
        }}
      >
        <label className="field">
          <span>{signIn.canBrowse ? msg('Or paste a Glean API token') : msg('Glean API token')}</span>
          <input type="password" value={token} autoComplete="off" onChange={(e) => setToken(e.target.value)} disabled={busy} spellCheck={false} />
        </label>
        <button type="submit" className="btn" disabled={busy || !instance.trim() || !token.trim()}>
          {msg('Use Token')}
        </button>
      </form>
      {!signIn.canBrowse && <p className="chat-intro">{msg('In a browser the token is kept only until this tab closes. Glean answers only its own websites, so this works through the desktop app or a proxy.')}</p>}
      {error && (
        <p className="print-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Conversation({ signIn, account, run, approve, commandLabel, onSignedOut }: { signIn: GleanSignIn; account: GleanAccount; run: AssistantRun; approve: Props['approve']; commandLabel: Props['commandLabel']; onSignedOut: (why: string | null) => void }) {
  const provider = useMemo(() => new GleanProvider(signIn.transport(), { agentType: agentTypeLabel }), [signIn, account]);
  const tools = useMemo(() => mcpToolHost({ run, approve }), [run, approve]);
  const describe: Describe = (name, args) => describeToolCall(name, args, { commandLabel, toolTitle: (n) => tools.title(n) });
  const [models, setModels] = useState<ChatModel[]>([]);
  const [modelId, setModelId] = useState(() => remembered(MODEL_KEY) || 'AUTO');
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [streaming, setStreaming] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState<ToolCall | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const turns = useRef<ChatTurn[]>([]);
  const abort = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    provider.models(controller.signal).then(
      (list) => setModels(list),
      (err: unknown) => {
        if (err instanceof ChatAuthError) onSignedOut(errorText(err));
      },
    );
    return () => controller.abort();
  }, [provider]);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [entries, streaming]);

  const busy = sending;
  const send = async () => {
    const text = draft.trim();
    if (!text || abort.current) return;
    const controller = new AbortController();
    abort.current = controller;
    setSending(true);
    setDraft('');
    setError(null);
    setStreaming('');
    try {
      turns.current = await runChatTurn({
        provider,
        modelId,
        host: tools,
        turns: turns.current,
        userText: text,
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
          onToolStart: (call) => setRunning(call),
          onEntry: (entry) => {
            if (entry.kind === 'assistant') setStreaming(null);
            if (entry.kind === 'tool') setRunning(null);
            setEntries((list) => [...list, entry]);
          },
        },
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        if (err instanceof ChatAuthError) onSignedOut(errorText(err));
        else setError(errorText(err));
      }
    } finally {
      if (abort.current === controller) {
        abort.current = null;
        setSending(false);
      }
      setStreaming(null);
      setStatus(null);
      setRunning(null);
    }
  };
  const stop = () => {
    abort.current?.abort();
    abort.current = null;
    setSending(false);
    setStreaming(null);
  };
  const clear = () => {
    stop();
    turns.current = [];
    setEntries([]);
    setError(null);
  };
  const groups: { key: ChatModel['group']; label: string }[] = [
    { key: 'modes', label: msg('Glean assistant') },
    { key: 'agents', label: msg('Your agents') },
  ];
  const current = models.find((m) => m.id === modelId);

  return (
    <div className="chat-panel">
      <div className="chat-bar">
        <select
          className="chat-model"
          aria-label={msg('Model')}
          value={current ? modelId : ''}
          title={current?.description ?? ''}
          onChange={(e) => {
            setModelId(e.target.value);
            remember(MODEL_KEY, e.target.value);
          }}
        >
            {!current && <option value="">{models.length ? msg('Choose a model') : msg('Loading…')}</option>}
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
        <button type="button" className="btn small" onClick={clear} disabled={!entries.length && !busy}>
          {msg('New Chat')}
        </button>
        <button
          type="button"
          className="btn small flat"
          title={account.origin}
          onClick={() => {
            stop();
            void signIn.signOut().then(() => onSignedOut(null));
          }}
        >
          {msg('Sign Out')}
        </button>
      </div>
      <div className="chat-list" ref={listRef} role="log" aria-live="polite" aria-label={msg('Conversation')}>
        {!entries.length && streaming === null && <p className="chat-intro">{msg('Ask about the open drawings, or ask Glean to mark them up. Glean sees what its tools return, not the drawing itself.')}</p>}
        {entries.map((entry, i) => (
          <Entry key={i} entry={entry} describe={describe} />
        ))}
        {status && !running && (streaming === null || !displayText(streaming)) && <p className="chat-status">{status}</p>}
        {streaming !== null && !running && displayText(streaming) !== '' && <div className="chat-msg assistant streaming">{displayText(streaming)}</div>}
        {running && <ToolRow className="running" action={describe(running.name, running.arguments)} pending args={running.arguments} />}
        {error && (
          <p className="print-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <form
        className="chat-input"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          value={draft}
          aria-label={msg('Message')}
          placeholder={msg('Message Glean')}
          rows={3}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {busy ? (
          <button type="button" className="btn" onClick={stop}>
            {msg('Stop')}
          </button>
        ) : (
          <button type="submit" className="btn primary" disabled={!draft.trim()}>
            {msg('Send')}
          </button>
        )}
      </form>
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
function ToolRow({ action, args, result, ok, pending, className }: { action: ActionText; args: Record<string, unknown>; result?: string; ok?: boolean; pending?: boolean; className: string }) {
  const asked = action.details.length ? action.details : keyValues(args);
  const summary = pending ? msg('{action}…', { action: action.summary }) : ok ? action.summary : msg('Not done: {action}', { action: action.summary });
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

function Entry({ entry, describe }: { entry: ChatEntry; describe: Describe }) {
  switch (entry.kind) {
    case 'user':
      return <div className="chat-msg user">{entry.text}</div>;
    case 'assistant': {
      const text = displayText(entry.text);
      if (!text && !entry.sources.length) return null;
      return (
        <div className="chat-msg assistant">
          {text && <div className="chat-text">{text}</div>}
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
      return <p className="chat-status warn">{entry.code === 'stepLimit' ? msg('Stopped after {count} rounds of tools. Send another message to let Glean continue.', { count: Number(entry.detail) }) : msg('Glean asked for a tool in a form redcolumn could not read, twice, so nothing ran: {detail}', { detail: entry.detail })}</p>;
  }
}

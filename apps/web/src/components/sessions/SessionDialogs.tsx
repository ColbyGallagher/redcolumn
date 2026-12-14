import { msg, msgParts } from '@nb/i18n';
import { keyed } from '../../i18n/keyed';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { parseOneDriveInvite } from '../../studio/drive/onedrive';
import { isRelay, lastRelay, parseRelayInvite, relayNeedsHttps, relayOrigin } from '../../studio/drive/relay';
import { parseSecret } from '../../studio/crypto/keys';
import { rememberSessionKeys } from '../../studio/crypto/store';
import type { AccessPolicy } from '../../studio/protocol';
import type { Backend } from '../../studio/types';
import { AccessEditor, emptyPolicy } from './AccessEditor';
import { studioIdText } from '../studio/chrome';

/** A document to put in a new session: one already open or in the library, or a file from disk. */
export type DocumentSource = { kind: 'file'; fileId: string; name: string } | { kind: 'upload'; file: File; name: string };

export interface StartRequest {
  name: string;
  backend: Backend;
  addDocuments: boolean;
  linkCanEdit: boolean;
  access: AccessPolicy;
  documents: DocumentSource[];
  saveCopy: boolean;
  invite: boolean;
  /** When the session ends by itself (ms), or null. */
  expiresAt: number | null;
  /** End-to-end encrypted: the key travels in the invite link, and the drive stores only ciphertext. */
  encrypt: boolean;
  /** The relay's address, for a session on a relay. */
  relay?: string;
}

/** The relay this site was built with (VITE_RELAY_URL), if any. */
const builtInRelay = (): string => (import.meta.env.VITE_RELAY_URL as string | undefined) ?? '';

/** A time for a datetime-local input (local time), and back. */
const toLocalInput = (t: number | null | undefined) => {
  if (!t) return '';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fromLocalInput = (s: string) => (s ? new Date(s).getTime() : null);

/** End date, and what attendees may do besides markups: save copies, invite others. */
function MoreOptions({ ends, setEnds, saveCopy, setSaveCopy, invite, setInvite }: { ends: string; setEnds: (v: string) => void; saveCopy: boolean; setSaveCopy: (v: boolean) => void; invite: boolean; setInvite: (v: boolean) => void }) {
  const past = !!ends && (fromLocalInput(ends) ?? 0) <= Date.now();
  return (
    <>
      <label className="check" title={msg('Attendees may download, export and print the documents (with markups)')}>
        {keyed(msgParts('{input}Attendees may save copies of documents', { input: <input type="checkbox" checked={saveCopy} onChange={(e) => setSaveCopy(e.target.checked)} /> }))}
      </label>
      <label className="check" title={msg('Attendees see the invite link')}>
        {keyed(msgParts('{input}Attendees may invite others', { input: <input type="checkbox" checked={invite} onChange={(e) => setInvite(e.target.checked)} /> }))}
      </label>
      <label className="row" title={msg('The session closes by itself then: everyone\'s documents become read-only. Its files stay until the host ends it.')}>
        {msg('Closes')}
        <input type="datetime-local" value={ends} onChange={(e) => setEnds(e.target.value)} />
        {ends && (
          <button type="button" className="btn small flat" onClick={() => setEnds('')}>
            {msg('Never')}
          </button>
        )}
      </label>
      {past && <p className="print-hint">{msg('The end date must be in the future.')}</p>}
    </>
  );
}

export const sessionEndIsValid = (ends: string) => !ends || (fromLocalInput(ends) ?? 0) > Date.now();

/** Drops unnamed groups before a policy is saved. */
export const tidyPolicy = (p: AccessPolicy): AccessPolicy => ({ ...p, groups: p.groups.filter((g) => g.name.trim()).map((g) => ({ ...g, name: g.name.trim() })) });

export function Dialog({ title, className, onClose, children }: { title: string; className?: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className={`modal session-dialog ${className ?? ''}`} role="dialog" aria-modal="true" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <div className="rc-dialog-h">
          <h3>{title}</h3>
          <button type="button" className="rc-dialog-x" aria-label={msg('Close')} onClick={onClose}>
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

type Step = 'general' | 'documents' | 'people';

/** Start New Session: name and options, the documents to share, and who may do what. */
export function StartSessionDialog({
  me,
  oneDriveAvailable,
  folderAvailable = false,
  openFiles,
  library,
  initialDocs,
  microsoftEmail,
  busy,
  onStart,
  onClose,
}: {
  me: string;
  oneDriveAvailable: boolean;
  /** Sessions can live in a shared folder on this computer (the desktop app). */
  folderAvailable?: boolean;
  /** Documents open in tabs (local ones, not already in a session). */
  openFiles: { id: string; name: string }[];
  library: { id: string; name: string }[];
  /** Documents to start with instead of every open one. */
  initialDocs?: string[] | null;
  /** The signed-in Microsoft email, if any. */
  microsoftEmail?: string | null;
  busy: boolean;
  onStart: (req: StartRequest) => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>('general');
  const [relay, setRelay] = useState(() => lastRelay() || builtInRelay());
  const [backend, setBackend] = useState<Backend>(() => (lastRelay() ? 'relay' : oneDriveAvailable ? 'onedrive' : folderAvailable ? 'folder' : 'relay'));
  const inFolder = backend === 'folder';
  const onRelay = backend === 'relay';
  const relayAt = relayOrigin(relay);
  const backendAvailable = inFolder ? folderAvailable : onRelay ? !!relayAt : oneDriveAvailable;
  const places = (oneDriveAvailable ? 1 : 0) + 1 + (folderAvailable ? 1 : 0);
  // A relay that serves this page is the one to use.
  useEffect(() => {
    if (relay || !/^https?:$/.test(window.location.protocol)) return;
    let live = true;
    void isRelay(window.location.origin).then((yes) => {
      if (!live || !yes) return;
      setRelay((r) => r || window.location.origin);
      if (!oneDriveAvailable) setBackend('relay');
    });
    return () => {
      live = false;
    };
  }, []);
  const [name, setName] = useState('');
  const [addDocuments, setAddDocuments] = useState(true);
  const [linkCanEdit, setLinkCanEdit] = useState(false);
  const [encrypt, setEncrypt] = useState(true);
  const [saveCopy, setSaveCopy] = useState(true);
  const [invite, setInvite] = useState(true);
  const [ends, setEnds] = useState('');
  const [policy, setPolicy] = useState<AccessPolicy>(emptyPolicy);
  const [docs, setDocs] = useState<DocumentSource[]>(() =>
    initialDocs
      ? initialDocs.flatMap((id) => {
          const f = openFiles.find((x) => x.id === id) ?? library.find((x) => x.id === id);
          return f ? [{ kind: 'file' as const, fileId: f.id, name: f.name }] : [];
        })
      : openFiles.map((f) => ({ kind: 'file' as const, fileId: f.id, name: f.name })),
  );
  const [libraryPick, setLibraryPick] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => nameRef.current?.focus(), []);

  const hasFile = (id: string) => docs.some((d) => d.kind === 'file' && d.fileId === id);
  const addFile = (id: string, fileName: string) => !hasFile(id) && setDocs((d) => [...d, { kind: 'file', fileId: id, name: fileName }]);
  const available = library.filter((f) => !hasFile(f.id));
  const steps: { id: Step; label: string }[] = [
    { id: 'general', label: msg('General') },
    { id: 'documents', label: msg('Documents ({count})', { count: docs.length }) },
    { id: 'people', label: msg('Attendees ({count})', { count: policy.people.length }) },
  ];

  return (
    <Dialog title={msg('Start a New Session')} className="wide" onClose={onClose}>
      <nav className="dialog-steps" role="tablist">
        {steps.map((s) => (
          <button key={s.id} type="button" role="tab" aria-selected={step === s.id} className={step === s.id ? 'active' : ''} onClick={() => setStep(s.id)}>
            {s.label}
          </button>
        ))}
      </nav>
      <form
        className="dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) {
            setStep('general');
            nameRef.current?.focus();
            return;
          }
          if (!sessionEndIsValid(ends) || !backendAvailable) return;
          // A shared folder is protected by whoever shares it: its sessions have no link and are not encrypted.
          // A relay session is always encrypted, and its link lets attendees in to mark up (what each may do is set below).
          onStart({
            name: name.trim(),
            backend,
            addDocuments,
            linkCanEdit: inFolder ? false : onRelay ? true : linkCanEdit,
            access: tidyPolicy(policy),
            documents: docs,
            saveCopy,
            invite,
            expiresAt: fromLocalInput(ends),
            encrypt: inFolder ? false : onRelay ? true : encrypt,
            ...(onRelay && relayAt ? { relay: relayAt } : {}),
          });
        }}
      >
        {step === 'general' && (
          <div className="dialog-pane">
            <label className="stack">
              {keyed(msgParts('Session name{input}', { input: <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} placeholder={msg('Level 2 coordination')} maxLength={120} required /> }))}
            </label>
            {places > 1 ? (
              <fieldset className="stack">
                <legend>{msg('Where the session lives')}</legend>
                {oneDriveAvailable && (
                  <label className="check">
                    {keyed(msgParts('{input}OneDrive (everyone signs in with Microsoft)', { input: <input type="radio" name="session-backend" checked={backend === 'onedrive'} onChange={() => setBackend('onedrive')} /> }))}
                  </label>
                )}
                <label className="check">
                  {keyed(msgParts('{input}A relay your team runs (no sign-in)', { input: <input type="radio" name="session-backend" checked={onRelay} onChange={() => setBackend('relay')} /> }))}
                </label>
                {folderAvailable && (
                  <label className="check">
                    {keyed(msgParts('{input}A shared folder on this computer (OneDrive, Dropbox, Teams or a network drive)', { input: <input type="radio" name="session-backend" checked={inFolder} onChange={() => setBackend('folder')} /> }))}
                  </label>
                )}
              </fieldset>
            ) : null}
            {onRelay && (
              <label className="stack">
                {keyed(
                  msgParts('Relay address{input}', {
                    // i18n-ignore: an example address
                    input: <input value={relay} onChange={(e) => setRelay(e.target.value)} placeholder="https://relay.example:8787" autoComplete="off" spellCheck={false} aria-invalid={relay.trim() !== '' && !relayAt} />,
                  }),
                )}
              </label>
            )}
            <p className="hint">
              {inFolder
                ? msg('You choose a folder everyone in the session can reach; the session gets its own folder inside it. No sign-in: anyone who can open that folder joins by choosing it in Join Session.')
                : onRelay
                  ? relayAt && relayNeedsHttps(relayAt)
                    ? msg('Browsers only encrypt on https or on this computer: give the relay a certificate (see Help) and use its https address.')
                    : msg('The session is kept on a relay your team runs (see Help). No sign-in: anyone with the invite link joins. It is always end-to-end encrypted, so the relay stores only scrambled files.')
                  : msg('The session is a shared folder in your OneDrive; everyone signs in with Microsoft.')}
            </p>
            <fieldset className="stack">
              <legend>{msg('Options')}</legend>
              <label className="check">
                {keyed(msgParts('{input}Attendees who can comment may also add documents', { input: <input type="checkbox" checked={addDocuments} onChange={(e) => setAddDocuments(e.target.checked)} /> }))}
              </label>
              <MoreOptions ends={ends} setEnds={setEnds} saveCopy={saveCopy} setSaveCopy={setSaveCopy} invite={invite} setInvite={setInvite} />
              {backend === 'onedrive' && (
                <>
                  <label className="check" title={msg('Off: the link gives view-only access, and people who mark up or chat are invited by email. The link stops letting new people in when the session ends, or after a week.')}>
                    {keyed(msgParts('{input}Anyone with the link can edit the OneDrive folder', { input: <input type="checkbox" checked={linkCanEdit} onChange={(e) => setLinkCanEdit(e.target.checked)} /> }))}
                  </label>
                  <label className="check" title={msg('The key is in the invite link after #, which is never sent to Microsoft or anyone else. The PDFs cannot be previewed in OneDrive, and a lost invite link cannot be recovered.')}>
                    {keyed(msgParts('{input}Encrypt end to end (Microsoft stores only scrambled files)', { input: <input type="checkbox" checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} /> }))}
                  </label>
                </>
              )}
            </fieldset>
            <p className="hint">
              {keyed(msgParts('You host as {b}{value}. {value2}', { b: <b>{me}</b>, value: backend === 'onedrive' && microsoftEmail ? ` (${microsoftEmail})` : '', value2: backend !== 'onedrive' ? msg('Attendees are known by the name they set in redcolumn.') : msg('Add people by their Microsoft account email.') }))}
            </p>
          </div>
        )}

        {step === 'documents' && (
          <div className="dialog-pane">
            <p className="hint">{msg('Everyone in the session sees these PDFs. Markups already on open documents come along.')}</p>
            <ul className="dialog-list">
              {docs.length === 0 && <li className="empty">{msg('No documents yet. You can also add them once the session has started.')}</li>}
              {docs.map((d, i) => (
                <li key={d.kind === 'file' ? d.fileId : `${d.name}-${i}`}>
                  <span className="name" title={d.name}>
                    {d.name}
                  </span>
                  <span className="tag">{d.kind === 'upload' ? msg('from disk') : openFiles.some((f) => f.id === d.fileId) ? msg('open') : msg('library')}</span>
                  <button type="button" className="btn small flat" title={msg('Remove')} onClick={() => setDocs((all) => all.filter((_, j) => j !== i))}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
            <div className="row">
              {openFiles.some((f) => !hasFile(f.id)) && (
                <button type="button" className="btn" onClick={() => openFiles.forEach((f) => addFile(f.id, f.name))}>
                  {msg('Add open documents')}
                </button>
              )}
              <select value={libraryPick} aria-label={msg('Add from library')} onChange={(e) => setLibraryPick(e.target.value)} disabled={!available.length}>
                <option value="">{available.length ? msg('Add from library…') : msg('Library: nothing else to add')}</option>
                {available.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn"
                disabled={!libraryPick}
                onClick={() => {
                  const f = library.find((x) => x.id === libraryPick);
                  if (f) addFile(f.id, f.name);
                  setLibraryPick('');
                }}
              >
                {msg('Add')}
              </button>
              <button type="button" className="btn" onClick={() => fileRef.current?.click()}>
                {msg('Browse…')}
              </button>
              <input
                ref={fileRef}
                type="file"
                accept="application/pdf"
                multiple
                hidden
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])];
                  e.target.value = '';
                  setDocs((d) => [...d, ...files.map((file) => ({ kind: 'upload' as const, file, name: file.name }))]);
                }}
              />
            </div>
          </div>
        )}

        {step === 'people' && (
          <div className="dialog-pane">
            <AccessEditor policy={policy} onChange={setPolicy} host={me} />
            <p className="hint">
              {inFolder
                ? msg('Who can join is up to whoever shares the folder: add people there and tell them where it is. This list only sets what each person may do.')
                : msg('People entered as email addresses are also invited to the OneDrive folder by email.')}
            </p>
          </div>
        )}

        <div className="actions">
          {step !== 'general' && (
            <button type="button" className="btn flat" onClick={() => setStep(step === 'people' ? 'documents' : 'general')}>
              {msg('Back')}
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          {step !== 'people' && (
            <button type="button" className="btn" onClick={() => setStep(step === 'general' ? 'documents' : 'people')}>
              {msg('Next')}
            </button>
          )}
          <button type="submit" className="btn primary" disabled={busy || !name.trim() || !backendAvailable}>
            {busy ? msg('Starting…') : inFolder ? msg('Choose folder and start') : msg('Start session')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Join by pasting a session link. */
export function JoinSessionDialog({
  me,
  oneDriveAvailable,
  busy,
  onJoinOneDrive,
  onJoinRelay,
  onJoinFolder,
  onClose,
}: {
  me: string;
  oneDriveAvailable: boolean;
  busy: boolean;
  onJoinOneDrive: (shareId: string) => void;
  /** Joins a session on a relay, by its session ID. */
  onJoinRelay: (id: string) => void;
  /** Opens a session folder on this computer (the desktop app only). */
  onJoinFolder?: () => void;
  onClose: () => void;
}) {
  const [link, setLink] = useState('');
  const relayId = parseRelayInvite(link);
  const oneDriveId = relayId || !oneDriveAvailable ? null : parseOneDriveInvite(link);
  return (
    <Dialog title={msg('Join Session')} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const id = relayId ?? oneDriveId;
          if (!id) return;
          // An encrypted session's key is in the link after #.
          const secret = parseSecret(link);
          if (secret) rememberSessionKeys(id, secret);
          if (relayId) onJoinRelay(relayId);
          else onJoinOneDrive(id);
        }}
      >
        <p>{msg('You join as {me}. The easiest way in is the invite link from the host.', { me })}</p>
        <div className="row">
          <input
            autoFocus
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder={oneDriveAvailable ? msg('Paste the invite link (relay or OneDrive)') : msg('Paste the invite link')}
            autoComplete="off"
            aria-label={msg('Session invite link')}
            aria-invalid={link.trim() !== '' && !relayId && !oneDriveId}
          />
        </div>
        {onJoinFolder && (
          <p className="hint">
            {msg('Session in a shared folder?')}{' '}
            <button type="button" className="rc-text-btn" disabled={busy} onClick={onJoinFolder}>
              {msg('Open the session folder on this computer…')}
            </button>
          </p>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={(!relayId && !oneDriveId) || busy}>
            {busy ? msg('Joining…') : msg('Join session')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const splitWhen = (t: number | null) => {
  if (!t) return { date: '', time: '17:00' };
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: `${p(d.getHours())}:${p(d.getMinutes())}` };
};

const joinWhen = (date: string, time: string) => (date ? new Date(`${date}T${time || '00:00'}`).getTime() : null);

const spaceLabel = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** The host's session window: name, who may attend, and what they may do. */
export function SessionSettingsDialog({
  id,
  documents,
  onAddFiles,
  onUpdateDocument,
  onRemoveDocument,
  onEnd,
  name,
  host,
  createdAt,
  attendeeNames,
  policy,
  addDocuments,
  saveCopy: initialSaveCopy,
  invite: initialInvite,
  expiresAt,
  busy,
  onSave,
  onClose,
}: {
  id: string;
  /** The session's documents, which the host can add to, update and remove here. */
  documents: { id: string; name: string; addedBy: string; size: number }[];
  onAddFiles: (files: File[]) => void;
  onUpdateDocument: (docId: string, file: File) => void;
  onRemoveDocument: (docId: string) => void;
  /** Closes this window and starts ending the session. Omitted where the session cannot be ended. */
  onEnd?: () => void;
  name: string;
  host: string;
  createdAt: number;
  attendeeNames: string[];
  policy: AccessPolicy;
  addDocuments: boolean;
  saveCopy: boolean;
  invite: boolean;
  expiresAt: number | null;
  busy: boolean;
  /** `close` is false for Apply, which keeps the window open. */
  onSave: (patch: { name: string; access: AccessPolicy; addDocuments: boolean; saveCopy: boolean; invite: boolean; expiresAt: number | null }, close: boolean) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'general' | 'attendees' | 'permissions'>('general');
  const [draftName, setDraftName] = useState(name);
  const [draft, setDraft] = useState(policy);
  const [docs, setDocs] = useState(addDocuments);
  const [saveCopy, setSaveCopy] = useState(initialSaveCopy);
  const [invite, setInvite] = useState(initialInvite);
  const initialWhen = splitWhen(expiresAt);
  const [expiryOn, setExpiryOn] = useState(!!expiresAt);
  const [expiryDate, setExpiryDate] = useState(initialWhen.date);
  const [expiryTime, setExpiryTime] = useState(initialWhen.time);
  const addRef = useRef<HTMLInputElement>(null);
  const users = new Set(attendeeNames.map((n) => n.trim().toLowerCase()).filter(Boolean)).size;
  const bytes = documents.reduce((sum, d) => sum + d.size, 0);
  const expiryError = expiryOn && (!expiryDate || (joinWhen(expiryDate, expiryTime) ?? 0) <= Date.now());
  const commit = (close: boolean) => {
    if (expiryError) {
      setTab('general');
      return;
    }
    onSave(
      {
        name: draftName.trim() || name,
        access: tidyPolicy(draft),
        addDocuments: docs,
        saveCopy,
        invite,
        expiresAt: expiryOn ? joinWhen(expiryDate, expiryTime) : null,
      },
      close,
    );
  };
  return (
    <Dialog title={msg('Session Settings')} className="wide rc-light" onClose={onClose}>
      <form
        className="dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          commit(true);
        }}
      >
        <nav className="dialog-steps" role="tablist">
          {(
            [
              ['general', 'General'],
              ['attendees', 'Attendees'],
              ['permissions', 'Permissions'],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="dialog-pane">
          {tab === 'general' && (
            <>
              <dl className="rc-set-grid">
                <dt>{msg('Session Name')}</dt>
                <dd>
                  <input aria-label={msg('Session Name')} value={draftName} onChange={(e) => setDraftName(e.target.value)} maxLength={120} />
                </dd>
                <dt>{msg('Session ID')}</dt>
                <dd>
                  <input aria-label={msg('Session ID')} value={studioIdText(id)} readOnly />
                </dd>
                <dt>{msg('Total Users')}</dt>
                <dd>{users}</dd>
                <dt>{msg('Total Files')}</dt>
                <dd>{documents.length}</dd>
                <dt>{msg('Total Space')}</dt>
                <dd>{spaceLabel(bytes)}</dd>
                <dt>{msg('Created On')}</dt>
                <dd>{new Date(createdAt).toLocaleString()}</dd>
                <dt>{msg('Expiry')}</dt>
                <dd>
                  <span className="rc-expiry">
                    <label className="check">
                      {keyed(msgParts('{input}Enabled', { input: <input type="checkbox" checked={expiryOn} onChange={(e) => setExpiryOn(e.target.checked)} /> }))}
                    </label>
                    <input type="date" aria-label={msg('Expiry date')} value={expiryDate} disabled={!expiryOn} onChange={(e) => setExpiryDate(e.target.value)} />
                    <input type="time" aria-label={msg('Expiry time')} value={expiryTime} disabled={!expiryOn} onChange={(e) => setExpiryTime(e.target.value)} />
                  </span>
                </dd>
              </dl>
              {expiryError && <p className="print-hint">{msg('The end date must be in the future.')}</p>}
            </>
          )}
          {tab === 'attendees' && <AccessEditor policy={draft} onChange={setDraft} host={host} />}
          {tab === 'permissions' && (
            <>
              <label className="check">
                {keyed(msgParts('{input}Attendees who can comment may also add documents', { input: <input type="checkbox" checked={docs} onChange={(e) => setDocs(e.target.checked)} /> }))}
              </label>
              <label className="check" title={msg('Attendees may download, export and print the documents (with markups)')}>
                {keyed(msgParts('{input}Attendees may save copies of documents', { input: <input type="checkbox" checked={saveCopy} onChange={(e) => setSaveCopy(e.target.checked)} /> }))}
              </label>
              <label className="check" title={msg('Attendees see the invite link')}>
                {keyed(msgParts('{input}Attendees may invite others', { input: <input type="checkbox" checked={invite} onChange={(e) => setInvite(e.target.checked)} /> }))}
              </label>
              <fieldset>
                <legend>{msg('Documents ({count})', { count: documents.length })}</legend>
                {documents.length === 0 && <p className="hint">{msg('No documents yet.')}</p>}
                <ul className="plain-list manage-list">
                  {documents.map((d) => (
                    <li key={d.id}>
                      <span className="name" title={msg('Added by {addedBy} · {value} MB', { addedBy: d.addedBy, value: (d.size / 1e6).toFixed(1) })}>
                        {d.name}
                      </span>
                      <label className="btn small flat" title={msg('Replace with a new revision: pick the new PDF; markups stay on their pages')}>
                        {msg('Update…')}
                        <input
                          type="file"
                          accept="application/pdf,.pdf"
                          hidden
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            e.target.value = '';
                            if (f && confirm(msg('Update {name} to {name2}? Everyone\'s markups stay on the same pages of the new revision.', { name: d.name, name2: f.name }))) onUpdateDocument(d.id, f);
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn small flat danger"
                        onClick={() => {
                          if (confirm(msg('Remove {name} from the session? Its markups are kept but it is no longer listed.', { name: d.name }))) onRemoveDocument(d.id);
                        }}
                      >
                        {msg('Remove')}
                      </button>
                    </li>
                  ))}
                </ul>
                <button type="button" className="btn small" disabled={busy} onClick={() => addRef.current?.click()}>
                  {msg('Add PDFs…')}
                </button>
                <input
                  ref={addRef}
                  type="file"
                  accept="application/pdf"
                  multiple
                  hidden
                  onChange={(e) => {
                    const files = [...(e.target.files ?? [])];
                    e.target.value = '';
                    if (files.length) onAddFiles(files);
                  }}
                />
              </fieldset>
              {onEnd && (
                <button type="button" className="btn danger" disabled={busy} onClick={onEnd} title={msg('Save the documents, markups and record, then remove the session and its files for everyone')}>
                  {msg('End session…')}
                </button>
              )}
            </>
          )}
        </div>
        <div className="actions">
          <span className="spacer" />
          <button type="submit" className="btn" disabled={busy}>
            {msg('OK')}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={() => commit(false)}>
            {msg('Apply')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** How far ending a session has got: `done` of `total` steps, and what is happening now. */
export interface EndProgress {
  done: number;
  total: number;
  label: string;
}

/** What to save before a session is ended, and where. */
export interface EndSessionChoice {
  /** This computer (a folder the host picks), a new folder in their OneDrive, or a redcolumn Project. */
  destination: 'local' | 'onedrive' | 'project';
  projectId: string | null;
  /** Each document as a PDF with the markups of `authors`. */
  pdfs: boolean;
  authors: string[];
  /** Every markup in the session as one CSV. */
  markupsCsv: boolean;
  recordCsv: boolean;
  reportPdf: boolean;
  /** Session Roundtrip: documents to send back to the library with the markups of `authors`. */
  sendBack: string[];
}

/**
 * End Session: saves what the host chooses, then removes the session folder and every file in it
 * for everyone. Typing the session name is required, so it cannot happen by a stray click.
 */
export function EndSessionDialog({
  name,
  documents,
  authors,
  projects,
  oneDriveAvailable,
  busy,
  progress,
  error,
  onEnd,
  onClose,
  sendBack = [],
}: {
  name: string;
  documents: number;
  /** Everyone who made markups in the session. */
  authors: string[];
  /** Projects the files can go into. */
  projects: { id: string; name: string }[];
  oneDriveAvailable: boolean;
  busy: boolean;
  /** Where ending has got, while `busy`. */
  progress?: EndProgress | null;
  /** Why the last try stopped (nothing was removed). */
  error?: string | null;
  onEnd: (choice: EndSessionChoice) => void;
  onClose: () => void;
  /** Session Roundtrip: documents that came from the library, and where they would go back. */
  sendBack?: { docId: string; name: string; target: string }[];
}) {
  const [pdfs, setPdfs] = useState(documents > 0);
  const [chosen, setChosen] = useState<string[]>(authors);
  const [markupsCsv, setMarkupsCsv] = useState(documents > 0);
  const [recordCsv, setRecordCsv] = useState(true);
  const [reportPdf, setReportPdf] = useState(false);
  const [destination, setDestination] = useState<EndSessionChoice['destination']>('local');
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '');
  const [typed, setTyped] = useState('');
  const [back, setBack] = useState<string[]>(sendBack.map((d) => d.docId));
  const saving = pdfs || markupsCsv || recordCsv || reportPdf;
  const confirmed = typed.trim().toLowerCase() === name.trim().toLowerCase();
  const ready = confirmed && !busy && (!saving || destination !== 'project' || !!projectId);
  return (
    <Dialog title={msg('End “{name}”', { name })} className="wide" onClose={onClose}>
      <form
        className="dialog-body end-session"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready) return;
          onEnd({ destination, projectId: destination === 'project' ? projectId : null, pdfs, authors: chosen, markupsCsv, recordCsv, reportPdf, sendBack: back });
        }}
      >
        <div className="end-warning" role="alert">
          <b>{msg('Ending removes this session’s files for everyone.')}</b>
          <p>
            {msg('The session folder goes to the recycle bin, with every document, everyone’s markups, the chat and the Record in it. Attendees lose the session straight away and it leaves your Sessions list. Save what you need below first.')}
          </p>
          <p>{msg('Ask every reviewer to finish syncing before ending. This device cannot confirm changes still waiting on another reviewer’s computer or in a folder sync service.')}</p>
        </div>

        {sendBack.length > 0 && (
          <fieldset>
            <legend>{msg('Send back (Session Roundtrip)')}</legend>
            {sendBack.map((d) => (
              <label key={d.docId} className="check">
                <input type="checkbox" checked={back.includes(d.docId)} onChange={(e) => setBack((b) => (e.target.checked ? [...b, d.docId] : b.filter((x) => x !== d.docId)))} />
                {d.name}: {d.target}
              </label>
            ))}
            <span className="hint">{msg('With the markups of the people chosen below.')}</span>
          </fieldset>
        )}

        <fieldset>
          <legend>{msg('Save before ending')}</legend>
          <label className="check">
            {keyed(msgParts('{input}Documents as PDFs ({documents}), with the markups of:', { input: <input type="checkbox" checked={pdfs} disabled={!documents} onChange={(e) => setPdfs(e.target.checked)} />, documents }))}
          </label>
          {(pdfs || back.length > 0) && (
            <div className="finish-authors">
              {authors.length ? (
                authors.map((a) => (
                  <label key={a} className="check">
                    <input type="checkbox" checked={chosen.includes(a)} onChange={(e) => setChosen((c) => (e.target.checked ? [...c, a] : c.filter((x) => x !== a)))} />
                    {a}
                  </label>
                ))
              ) : (
                <span className="hint">{msg('Nobody has made markups yet.')}</span>
              )}
            </div>
          )}
          <label className="check">
            {keyed(msgParts('{input}Markups as CSV (every markup, one row each)', { input: <input type="checkbox" checked={markupsCsv} disabled={!documents} onChange={(e) => setMarkupsCsv(e.target.checked)} /> }))}
          </label>
          <label className="check">
            {keyed(msgParts('{input}Session record as CSV (chat, joins, every change)', { input: <input type="checkbox" checked={recordCsv} onChange={(e) => setRecordCsv(e.target.checked)} /> }))}
          </label>
          <label className="check">
            {keyed(msgParts('{input}Session report as PDF (documents, attendees, markups and the record)', { input: <input type="checkbox" checked={reportPdf} onChange={(e) => setReportPdf(e.target.checked)} /> }))}
          </label>
        </fieldset>

        <fieldset disabled={!saving}>
          <legend>{msg('Save to')}</legend>
          <label className="check">
            {keyed(msgParts('{input}This computer (you choose a folder)', { input: <input type="radio" name="end-dest" checked={destination === 'local'} onChange={() => setDestination('local')} /> }))}
          </label>
          {oneDriveAvailable && (
            <label className="check">
              {keyed(msgParts('{input}OneDrive (a new folder in Apps/redcolumn)', { input: <input type="radio" name="end-dest" checked={destination === 'onedrive'} onChange={() => setDestination('onedrive')} /> }))}
            </label>
          )}
          <label className="check" title={projects.length ? undefined : msg('You have no Projects. Make one in the Projects panel first.')}>
            <input type="radio" name="end-dest" checked={destination === 'project'} disabled={!projects.length} onChange={() => setDestination('project')} />
            {msg('A redcolumn Project')}
            {destination === 'project' && (
              <select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label={msg('Project')}>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </label>
          <span className="hint">{msg('If anything fails to save, the session is not ended and nothing is removed.')}</span>
        </fieldset>

        <div className="end-confirm">
          {!saving && <p className="end-nothing">{msg('Nothing will be saved. Everything in the session will be removed.')}</p>}
          <label className="stack">
            <span>
              {keyed(msgParts('To confirm, type the session name: {b}', { b: <b>{name}</b> }))}
            </span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={name} aria-label={msg('Type the session name to confirm')} autoComplete="off" spellCheck={false} />
          </label>
        </div>

        {busy && (
          <div className="upload-progress" role="status" aria-live="polite">
            <b>{progress ? msg('Step {count} of {total}', { count: Math.min(progress.done + 1, progress.total), total: progress.total }) : msg('Starting…')}</b>
            {progress && <span className="hint-text">{progress.label}</span>}
            <progress max={progress?.total ?? 1} value={progress?.done ?? 0} aria-label={msg('Progress ending the session')} />
            <span className="hint-text">{msg('Large files can take a while. The session is removed only once everything is saved, so keep this window open.')}</span>
          </div>
        )}
        {error && !busy && (
          <p className="session-error" role="alert">
            {msg('{error} The session was not ended.', { error })}
          </p>
        )}
        <div className="actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            {msg('Cancel')}
          </button>
          <button type="submit" className="btn danger" disabled={!ready} title={confirmed ? undefined : msg('Type the session name above first')}>
            {saving ? msg('Save, then end session and remove files') : msg('End session and remove files')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

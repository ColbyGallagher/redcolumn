/**
 * Invite links to a workspace hosted on someone's computer:
 * `redcolumn://join/?v=1&k=<hostId>&a=<host:port>[,<host:port>…]&t=<invite token>`.
 *
 * A link is outside data (a web page can open one), so it is taken apart here into plain strings and
 * nothing else, and opening one never connects: whoever listens to `JoinLinkInbox` must ask first.
 * The token is a secret. Nothing here puts it, or the link, in an error or a log.
 */
import { isHostId, parseHostAddress } from './pins';

export interface JoinLink {
  /** The host's key pin (pins.ts). */
  hostId: string;
  /** 1 to 8 `host:port`, lower case, without repeats, in the link's order. */
  addresses: string[];
  /** The invite token. A secret. */
  token: string;
}

export type JoinLinkProblem =
  | 'not-join-link'
  | 'too-long'
  | 'characters'
  | 'form'
  | 'repeated-parameter'
  | 'version'
  | 'unknown-parameter'
  | 'missing-parameter'
  | 'host-id'
  | 'addresses'
  | 'token';

export type JoinLinkResult = { ok: true; link: JoinLink } | { ok: false; reason: JoinLinkProblem };

const MAX_URL = 2000;
const MAX_ADDRESSES = 8;
/** The same as the web app's and the server's. */
const INVITE_TOKEN = /^[A-Za-z0-9_.-]{8,256}$/;
/** Meant to be a join link, well formed or not: also one with a user name, which is then refused. */
const LOOKS_LIKE_JOIN = /^redcolumn:\/\/(?:[^/?#]*@)?join(?![a-z0-9._-])/i;

export function isJoinLink(value: string): boolean {
  return LOOKS_LIKE_JOIN.test(value);
}

const refused = (reason: JoinLinkProblem): JoinLinkResult => ({ ok: false, reason });

/**
 * Strict: the text is read as it is, not through `URL`, which drops tabs and newlines and decodes
 * escapes. A link needs no escapes, so there are none.
 */
export function parseJoinLink(value: string): JoinLinkResult {
  if (!isJoinLink(value)) return refused('not-join-link');
  if (value.length > MAX_URL) return refused('too-long');
  // Printable ASCII without spaces, and no escapes.
  if (!/^[\x21-\x7e]+$/.test(value) || value.includes('%')) return refused('characters');
  const head = /^([a-z]+):\/\/join\/?\?/i.exec(value);
  // `join` is lower case; the scheme may not be.
  if (!head || !value.slice(head[1]!.length).startsWith('://join') || value.includes('#')) return refused('form');

  const params = new Map<string, string>();
  for (const part of value.slice(head[0].length).split('&')) {
    const equals = part.indexOf('=');
    if (equals < 1) return refused('form');
    const name = part.slice(0, equals);
    if (params.has(name)) return refused('repeated-parameter');
    params.set(name, part.slice(equals + 1));
  }
  // Before the other names: a later version may have more of them.
  const version = params.get('v');
  if (version !== undefined && version !== '1') return refused('version');
  if ([...params.keys()].some((name) => !['v', 'k', 'a', 't'].includes(name))) return refused('unknown-parameter');
  const hostId = params.get('k');
  const list = params.get('a');
  const token = params.get('t');
  if (version === undefined || hostId === undefined || list === undefined || token === undefined) return refused('missing-parameter');
  if (!isHostId(hostId)) return refused('host-id');

  const given = list.split(',');
  if (given.length > MAX_ADDRESSES) return refused('addresses');
  const addresses: string[] = [];
  for (const text of given) {
    const address = parseHostAddress(text);
    // Loopback is pinnable for the host's own app, but a link is for another computer.
    if (!address || address.host === '127.0.0.1') return refused('addresses');
    const normal = `${address.host}:${address.port}`;
    if (addresses.includes(normal)) return refused('addresses');
    addresses.push(normal);
  }
  if (!INVITE_TOKEN.test(token)) return refused('token');
  return { ok: true, link: { hostId, addresses, token } };
}

/** The join links on a command line (Windows and Linux), or the one URL macOS hands over. */
export function joinLinkArguments(argv: readonly string[]): JoinLinkResult[] {
  return argv.filter(isJoinLink).map(parseJoinLink);
}

/** Everything after `redcolumn://join` in a text that is about to be logged. */
export function redactJoinLinks(text: string): string {
  return text.replace(/(redcolumn(?::|%3a)(?:\/|%2f){2}join)[^\s'"]+/gi, '$1[REDACTED]');
}

/**
 * Where join links wait for whoever asks the person about them.
 *
 * One question at a time: of several links on one command line, the last good one is passed on, or
 * the last bad one when none is good. With nobody listening yet, only one is kept: a later link
 * replaces it, except that a bad one does not replace a good one.
 */
export class JoinLinkInbox {
  private waiting: JoinLinkResult | null = null;
  private listener: ((result: JoinLinkResult) => void) | null = null;

  receive(argv: readonly string[]): void {
    const found = joinLinkArguments(argv);
    const result = found.filter((r) => r.ok).at(-1) ?? found.at(-1);
    if (!result) return;
    if (this.listener) this.deliver(result);
    else if (result.ok || !this.waiting?.ok) this.waiting = result;
  }

  /** The one listener; a second replaces the first. A waiting link is passed on at once. Returns a way to stop. */
  listen(listener: (result: JoinLinkResult) => void): () => void {
    this.listener = listener;
    const waiting = this.waiting;
    this.waiting = null;
    if (waiting) this.deliver(waiting);
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  private deliver(result: JoinLinkResult): void {
    try {
      this.listener?.(result);
    } catch {
      // The error is not logged: it could quote the token. The rest of the command line still opens.
      console.warn('A join link could not be handled.');
    }
  }
}

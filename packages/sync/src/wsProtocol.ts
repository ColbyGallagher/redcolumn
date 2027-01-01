import type { Operation, ProtocolRange } from '@nb/ops';
import type { ServerMessage } from './types.ts';

/*
 * The JSON frames a client and a server exchange over the WebSocket. A connection first agrees a
 * protocol version (`hello`, `welcome`), then opens document streams. Everything about a stream's
 * content arrives as a `sync` frame carrying the message `SyncDocument` reads.
 *
 * An open document also brings what its project's stream holds about its markups: their issues and
 * status changes. A `send` frame names the open document; its operations are all for that
 * document's stream, or all for its project's.
 *
 * A message's `seq` counts the messages delivered on one open document; it is not a stream's own
 * position, which a client only ever holds sealed inside `cursor`.
 */

/*
 * Pointers (live cursors) are an optional part of the protocol. A client lists `pointers` among the
 * `features` in its `hello`, and a server that relays them lists it in its `welcome`. Neither side
 * sends a pointer frame to one that did not say so.
 */
export const WS_FEATURE_POINTERS = 'pointers';

/** A pointer's place: a page, from 0, and a point in that page's own coordinates, before any rotation. */
export interface PointerPlace {
  pageIndex: number;
  x: number;
  y: number;
  /** The revision the page belongs to: a document's stream is shared by people reading any of them. */
  revisionId?: string;
}

/** Where one connection's pointer is now; `at: null` when it has none to show. Never stored. */
export interface PointerMove {
  connectionId: string;
  at: PointerPlace | null;
}

/** The most pending operation ids an `open` frame lists. */
export const MAX_OPEN_PENDING_IDS = 4000;

/** WebSocket close code: the session ended (signed out, expired or the account disabled). */
export const WS_SESSION_ENDED = 4401;

/** Someone who has a document open. Never stored; gone when their connection is. */
export interface PresenceUser {
  connectionId: string;
  userId: string;
  name: string;
  /** The page they are looking at, from 0, once they have said. */
  pageIndex: number | null;
}

/**
 * What the signed-in person may do with statuses and ticks, worked out by the server from the
 * project's rules. A hint for the interface: the server checks every operation itself.
 */
/** Summary of one closer rule, sent so the UI can explain who may close when Closed is disabled. */
export type StatusCloserHint =
  | { kind: 'author' | 'assignee' | 'designer' | 'user' | 'group' | 'party' }
  | { kind: 'role'; role: string }
  | { kind: 'lane'; name: string };

/**
 * Markups, issues and replies already released to another side. None can be deleted; with `amend`
 * false none can be reworded or moved either. Status and ticks are not affected.
 */
export interface ReleasedItems {
  ids: readonly string[];
  amend: boolean;
}

export interface StatusRules {
  /** Set a status that does not close, which includes raising an issue for a markup. */
  changeStatus: boolean;
  tick: boolean;
  /** Ticking an open comment off closes it too, so it takes the right to close it. */
  tickCloses?: boolean;
  /** Which issues they may move into a closed status: any, only those they raised, or none. */
  close: 'any' | 'own' | 'none';
  /** Whether this member may change, move and delete other people's markups, comments and replies. */
  editAny?: boolean;
  /** Who the project's Process settings allow to close issues, for explaining a disabled Closed option. */
  closers?: readonly StatusCloserHint[];
  /** What this person's side has released to another side, on the document they have open. */
  released?: ReleasedItems;
}

export type ClientFrame =
  | { type: 'hello'; protocol: ProtocolRange; features?: readonly string[] }
  | { type: 'ping' }
  | { type: 'open'; streamId: string; cursor: string | null; pendingOpIds: readonly string[] }
  | { type: 'send'; streamId: string; ops: readonly Operation[] }
  | { type: 'presence'; streamId: string; pageIndex: number }
  | { type: 'pointer'; streamId: string; at: PointerPlace | null }
  | { type: 'close'; streamId: string };

export type ServerFrame =
  | {
      type: 'welcome';
      protocolVersion: number;
      user: { id: string; name: string };
      connectionId: string;
      /** The largest operation the server accepts, in bytes of JSON. */
      maxOpBytes: number;
      /** The largest batch of operations it accepts, in bytes of JSON. */
      maxBatchBytes: number;
      /** The optional parts of the protocol this server offers. */
      features?: readonly string[];
    }
  | { type: 'pong' }
  | { type: 'error'; code: string; message?: string; streamId?: string; server?: ProtocolRange }
  | { type: 'sync'; streamId: string; message: ServerMessage }
  | { type: 'presence'; streamId: string; users: PresenceUser[] }
  | { type: 'pointers'; streamId: string; moves: PointerMove[] }
  | { type: 'access'; streamId: string; role: string; rules?: StatusRules };

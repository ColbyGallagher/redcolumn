import type { PointerMove, PointerPlace, ServerFrame } from '@nb/sync';

/*
 * Pointers (live cursors) on their way through the server. A position is worth nothing once a newer
 * one exists, so none is ever stored, logged or queued: each connection holds at most the newest one
 * per person, for no longer than it takes to send it.
 */

/** Moves beyond this rate wait, only the newest of them. A client sends at most 20 a second. */
export const POINTER_RATE_PER_SECOND = 30;
/** How many may arrive at once, as after a stall on the way here. */
export const POINTER_BURST = 40;
/** A connection is sent pointers at most this often: what arrived meanwhile goes in one frame. */
export const POINTER_FLUSH_MS = 50;
/** While more than this waits to go out on a connection, pointers are held back, newest only. */
export const POINTER_MAX_BACKLOG_BYTES = 16 * 1024;
export const MAX_POINTER_COORDINATE = 1_000_000;
const REVISION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** A token bucket. `take` says whether one more may pass now. */
export class Allowance {
  private tokens: number;
  private at: number;
  private readonly now: () => number;
  private readonly perSecond: number;
  private readonly burst: number;

  // A clock that only goes forwards: the wall clock can be put back, which would stop everything.
  constructor(perSecond = POINTER_RATE_PER_SECOND, burst = POINTER_BURST, now: () => number = () => performance.now()) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.at = now();
  }

  take(): boolean {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** How long after a refused `take` the next one can pass, in milliseconds. */
  waitMs(): number {
    return Math.max(1, Math.ceil(((1 - this.tokens) / this.perSecond) * 1000));
  }
}

/**
 * A sender's moves, passed on as the allowance lets them. Those that find none left are not lost:
 * the newest of each key waits for room, so a pointer always arrives where it came to rest.
 */
export class PointerThrottle<K> {
  private readonly held = new Map<K, PointerPlace>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly allowance: Allowance;
  private readonly pass: (key: K, at: PointerPlace) => void;

  constructor(allowance: Allowance, pass: (key: K, at: PointerPlace) => void) {
    this.allowance = allowance;
    this.pass = pass;
  }

  /** Whether no place waits and no timer runs. */
  get idle(): boolean {
    return !this.held.size && this.timer === null;
  }

  move(key: K, at: PointerPlace): void {
    this.held.set(key, at);
    this.drain();
  }

  forget(key: K): void {
    this.held.delete(key);
    if (!this.held.size) this.stop();
  }

  dispose(): void {
    this.held.clear();
    this.stop();
  }

  private stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private drain(): void {
    for (const [key, at] of this.held) {
      if (!this.allowance.take()) break;
      this.held.delete(key);
      this.pass(key, at);
    }
    if (!this.held.size) this.stop();
    else
      this.timer ??= setTimeout(() => {
        this.timer = null;
        this.drain();
      }, this.allowance.waitMs());
  }
}

/**
 * What a client says about its pointer, checked: the place, `null` for none, or `undefined` when it
 * makes no sense and is to be ignored. Only the numbers and the revision's id are passed on.
 */
export function parsePointer(value: unknown, maxPageIndex: number): PointerPlace | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const { pageIndex, x, y, revisionId } = value as Record<string, unknown>;
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex > maxPageIndex) return undefined;
  const coordinate = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_POINTER_COORDINATE;
  if (!coordinate(x) || !coordinate(y)) return undefined;
  if (revisionId === undefined) return { pageIndex, x, y };
  if (typeof revisionId !== 'string' || !REVISION_ID_RE.test(revisionId)) return undefined;
  return { pageIndex, x, y, revisionId };
}

export interface PointerOutboxOptions {
  send: (frame: ServerFrame) => void;
  /** Bytes accepted for this connection and not yet on their way. */
  backlog: () => number;
}

/** The pointers one connection has still to be sent. */
export class PointerOutbox {
  private readonly options: PointerOutboxOptions;
  private readonly pending = new Map<string, Map<string, PointerPlace | null>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sentAt = -Infinity;

  constructor(options: PointerOutboxOptions) {
    this.options = options;
  }

  put(streamId: string, connectionId: string, at: PointerPlace | null): void {
    let moves = this.pending.get(streamId);
    if (!moves) {
      moves = new Map();
      this.pending.set(streamId, moves);
    }
    moves.set(connectionId, at);
    if (this.timer !== null) return;
    const wait = this.sentAt + POINTER_FLUSH_MS - performance.now();
    if (wait > 0) this.schedule(wait);
    else this.flush();
  }

  /** For someone who left a stream: nothing of theirs is sent after that. */
  forgetSender(streamId: string, connectionId: string): void {
    this.pending.get(streamId)?.delete(connectionId);
  }

  forgetStream(streamId: string): void {
    this.pending.delete(streamId);
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }

  private schedule(wait: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  private flush(): void {
    if (this.options.backlog() > POINTER_MAX_BACKLOG_BYTES) {
      this.schedule(POINTER_FLUSH_MS);
      return;
    }
    this.sentAt = performance.now();
    for (const [streamId, byConnection] of this.pending) {
      const moves: PointerMove[] = [...byConnection].map(([connectionId, at]) => ({ connectionId, at }));
      if (moves.length) this.options.send({ type: 'pointers', streamId, moves });
    }
    this.pending.clear();
  }
}

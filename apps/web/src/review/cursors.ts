import type { PointerMove, PointerPlace, PresenceUser } from '@nb/sync';

/*
 * Live cursors without the screen: how often this pointer is sent, and where the others' pointers
 * are at a given moment. `cursorLayer.ts` draws them.
 */

/** At most one move in this long, which is 20 a second. */
export const CURSOR_SEND_INTERVAL_MS = 50;
/** A pointer that has not moved for this long fades out, over `CURSOR_FADE_MS`. */
export const CURSOR_IDLE_MS = 5000;
export const CURSOR_FADE_MS = 1000;
/** How quickly a drawn cursor closes on where its owner's pointer went: the time to cover 63%. */
const SMOOTHING_MS = 45;

/** Dark enough for white text on each; a white edge keeps them apart from a dark drawing. */
const COLOURS = ['#c2185b', '#6a1b9a', '#1565c0', '#00695c', '#2e7d32', '#a84300', '#c62828', '#4527a0', '#00618a', '#7a5200'];

/** The same colour for the same person, on every screen. */
export function cursorColour(userId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < userId.length; i++) hash = Math.imul(hash ^ userId.charCodeAt(i), 0x01000193);
  return COLOURS[(hash >>> 0) % COLOURS.length]!;
}

const samePlace = (a: PointerPlace, b: PointerPlace) => a.pageIndex === b.pageIndex && a.x === b.x && a.y === b.y;

/**
 * Sends this pointer's moves no faster than the rate, the last of a burst included. Times itself by
 * the steady clock: the wall clock can be put back.
 */
export class PointerSender {
  private readonly send: (at: PointerPlace | null) => boolean;
  /** What the others were last told; `null` when they were told of none. */
  private told: PointerPlace | null = null;
  private waiting: PointerPlace | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sentAt = -Infinity;
  private again = false;

  /** `send` says whether the place went; one that did not is tried again. */
  constructor(send: (at: PointerPlace | null) => boolean) {
    this.send = send;
  }

  move(at: PointerPlace): void {
    this.waiting = at;
    if (this.timer !== null) return;
    const wait = this.sentAt + CURSOR_SEND_INTERVAL_MS - performance.now();
    if (wait <= 0) this.flush();
    else this.schedule(wait);
  }

  /** The next move is sent even where nothing moved, for someone who has only just joined. */
  repeat(): void {
    this.again = true;
  }

  /** There is no pointer to show: says so at once, if the others were told of one. */
  leave(): void {
    const shown = this.told !== null;
    this.reset();
    if (shown) this.send(null);
  }

  /** Forgets what was said and what is waiting, as when the connection is lost. */
  reset(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.waiting = null;
    this.told = null;
    this.again = false;
  }

  private schedule(wait: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  private flush(): void {
    const at = this.waiting;
    if (!at || (!this.again && this.told && samePlace(at, this.told))) {
      this.waiting = null;
      return;
    }
    this.sentAt = performance.now();
    if (!this.send(at)) {
      this.schedule(CURSOR_SEND_INTERVAL_MS);
      return;
    }
    this.waiting = null;
    this.told = at;
    this.again = false;
  }
}

export interface DrawnCursor {
  connectionId: string;
  name: string;
  colour: string;
  pageIndex: number;
  x: number;
  y: number;
  opacity: number;
}

interface Cursor {
  to: PointerPlace;
  x: number;
  y: number;
  movedAt: number;
}

/** Other people's pointers on one revision, as they are to be drawn. */
export class RemoteCursors {
  private readonly people = new Map<string, { name: string; userId: string }>();
  private readonly cursors = new Map<string, Cursor>();
  private framedAt = 0;

  /** Who is here, apart from this user in any window: only their pointers are shown. */
  setPeople(users: readonly PresenceUser[], ownUserId: string): void {
    this.people.clear();
    for (const u of users) if (u.userId !== ownUserId) this.people.set(u.connectionId, u);
    for (const id of this.cursors.keys()) if (!this.people.has(id)) this.cursors.delete(id);
  }

  apply(moves: readonly PointerMove[], revisionId: string | undefined, now: number): void {
    for (const { connectionId, at } of moves) {
      // A place on another revision of the document is a place on another drawing.
      if (!at || at.revisionId !== revisionId || !this.people.has(connectionId)) {
        this.cursors.delete(connectionId);
        continue;
      }
      const cursor = this.cursors.get(connectionId);
      // One that was not showing, or comes from another page, has nowhere to glide from.
      if (!cursor || cursor.to.pageIndex !== at.pageIndex) this.cursors.set(connectionId, { to: at, x: at.x, y: at.y, movedAt: now });
      else {
        cursor.to = at;
        cursor.movedAt = now;
      }
    }
  }

  clear(): void {
    this.cursors.clear();
  }

  /**
   * The cursors at `now`, and when to ask again: at the next frame while one is gliding or fading,
   * after `wait` ms when one is due to start fading, or not until something arrives. A cursor on a
   * page that is not `shown` is left out, and asks for nothing.
   */
  frame(now: number, reduceMotion: boolean, shown: (pageIndex: number) => boolean = () => true): { cursors: DrawnCursor[]; next: 'frame' | { wait: number } | null } {
    const elapsed = Math.max(0, now - this.framedAt);
    this.framedAt = now;
    const step = reduceMotion ? 1 : 1 - Math.exp(-elapsed / SMOOTHING_MS);
    const cursors: DrawnCursor[] = [];
    let moving = false;
    let wait = Infinity;
    for (const [connectionId, c] of this.cursors) {
      const idle = now - c.movedAt;
      if (idle >= CURSOR_IDLE_MS + CURSOR_FADE_MS) {
        this.cursors.delete(connectionId);
        continue;
      }
      if (!shown(c.to.pageIndex)) {
        // It is where its owner is when the page comes into view.
        c.x = c.to.x;
        c.y = c.to.y;
        continue;
      }
      c.x += (c.to.x - c.x) * step;
      c.y += (c.to.y - c.y) * step;
      if (Math.hypot(c.to.x - c.x, c.to.y - c.y) < 0.1) {
        c.x = c.to.x;
        c.y = c.to.y;
      } else moving = true;
      if (idle >= CURSOR_IDLE_MS) moving = true;
      else wait = Math.min(wait, CURSOR_IDLE_MS - idle);
      const { name, userId } = this.people.get(connectionId)!;
      cursors.push({
        connectionId,
        name,
        colour: cursorColour(userId),
        pageIndex: c.to.pageIndex,
        x: c.x,
        y: c.y,
        opacity: idle <= CURSOR_IDLE_MS ? 1 : 1 - (idle - CURSOR_IDLE_MS) / CURSOR_FADE_MS,
      });
    }
    return { cursors, next: moving ? 'frame' : wait < Infinity ? { wait } : null };
  }
}

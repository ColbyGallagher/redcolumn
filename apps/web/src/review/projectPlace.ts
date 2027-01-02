/*
 * Where someone was in a project, so that going to another tab and coming back does not start it
 * again: the section that was open, kept across a restart while the project's tab is, and, for as
 * long as the page is, the register's filter and how far down it was.
 */

/** Every section a project has; a stored name that is not one of these gives Documents. */
const SECTIONS = ['documents', 'register', 'process', 'help'] as const;
export type ProjectSection = (typeof SECTIONS)[number];

export interface Where {
  server: string;
  userId: string;
  projectId: string;
}

type Area = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const values = new Map<string, unknown>();

export const kept = <T>(key: string): T | undefined => values.get(key) as T | undefined;
export const keep = <T>(key: string, value: T): void => void values.set(key, value);

export const whereKey = ({ server, userId, projectId }: Where): string => `${server}:${userId}:${projectId}`;
const sectionKey = (where: Where) => `redcolumn.projectSection:${whereKey(where)}`;
const local = (area?: Area) => area ?? globalThis.localStorage;

const isSection = (value: unknown): value is ProjectSection => (SECTIONS as readonly unknown[]).includes(value);

export function rememberedSection(where: Where, area?: Area): ProjectSection {
  const here = values.get(sectionKey(where));
  if (isSection(here)) return here;
  try {
    const stored = local(area).getItem(sectionKey(where));
    if (isSection(stored)) return stored;
  } catch {
    // Nothing kept can be read.
  }
  return 'documents';
}

export function rememberSection(where: Where, section: ProjectSection, area?: Area): void {
  values.set(sectionKey(where), section);
  try {
    local(area).setItem(sectionKey(where), section);
  } catch {
    // Kept for as long as the page is.
  }
}

/**
 * Whether opening what a notification is about leaves the section on screen where it is, so there is
 * nothing to ask about first. Only what is already open, or what opens over it, does.
 */
export function staysOnPage(section: ProjectSection, target: { kind: string; projectId: string }, projectId: string, admin: boolean): boolean {
  if (target.projectId !== projectId) return false;
  if (target.kind === 'members') return admin;
  return target.kind === 'process' && section === 'process';
}

/** The project's tab was closed: a restart is not to bring back where it was. */
export function forgetStoredSection(where: Where, area?: Area): void {
  try {
    local(area).removeItem(sectionKey(where));
  } catch {
    // Nothing was stored.
  }
}

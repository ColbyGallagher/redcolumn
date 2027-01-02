// What to say when a server cannot be reached: who can do something about it. The names come from
// the person's own list of projects, kept on this device with the rest of their copy and dropped
// with it at sign-out, so that there is nobody to name for a person who is signed out.
import { formattingLocale, msg } from '@nb/i18n';
import type { ProjectContact, ServerSessionsResponse } from '../connect/client.ts';

const MOST_NAMED = 3;

export interface Unreachable {
  /** The server's key: `host:<hostId>` for one hosted on someone's computer. */
  storageKey: string;
  /** What a hosted server's computer calls itself, when known. */
  computer: string | null;
  list: ServerSessionsResponse | null;
  /** The project in front, or null when it is none of them in particular. */
  projectId: string | null;
  /** The email address of the person asking, who is not told to ask themselves. */
  self: string | null;
}

const person = ({ name, email }: ProjectContact) => `${name} (${email})`;

export function unreachableText({ storageKey, computer: named, list, projectId, self }: Unreachable): string {
  if (storageKey.startsWith('host:')) {
    const computer = named ?? msg('The computer hosting this workspace');
    const host = list?.hostedBy;
    if (host && host.email === self) return msg('{computer} cannot be reached. This computer hosts it: check in the hosting window that hosting is running.', { computer });
    if (host) {
      return msg('{computer} cannot be reached. It is hosted by {name} ({email}). It may be that the computer is off or not hosting; that it has not been allowed on its network, which is done there with Hosting on this computer > Allow on this network; or that the two computers are on different networks. Ask them to check.', {
        computer,
        name: host.name,
        email: host.email,
      });
    }
    return msg('{computer} cannot be reached. It may be that the computer is off or not hosting; that it has not been allowed on its network, which is done there with Hosting on this computer > Allow on this network; or that the two computers are on different networks. Ask the person hosting it to check.', { computer });
  }
  const projects = list?.projects.filter((p) => projectId === null || p.id === projectId) ?? [];
  const admins = [...new Map(projects.flatMap((p) => p.admins ?? []).map((a) => [a.email, a])).values()].filter((a) => a.email !== self).slice(0, MOST_NAMED);
  if (!admins.length) return msg('The server cannot be reached. Check your connection, or ask an administrator of the project.');
  const people = new Intl.ListFormat(formattingLocale(), { type: 'disjunction' }).format(admins.map(person));
  return msg('The server cannot be reached. Ask an administrator of the project for help: {people}.', { people });
}

import type { ChatConnector, ConnectorEnv } from './connector';

/**
 * The chat services the Chat panel offers. Each entry is small; its code loads when the chat opens.
 * Claude, ChatGPT and OpenAI-compatible servers are built in; another service (Glean) adds itself
 * with registerChatConnector from its own folder, imported with one line in main.tsx.
 */
export interface ConnectorEntry {
  id: string;
  /** Position in the service menu: lower first. */
  order: number;
  load(): Promise<(env: ConnectorEnv) => ChatConnector>;
}

const entries: ConnectorEntry[] = [
  { id: 'claude', order: 10, load: async () => (await import('./providers/claude/connector')).claudeConnector },
  { id: 'openai', order: 20, load: async () => (await import('./providers/openai/connector')).openaiConnector },
  { id: 'compatible', order: 30, load: async () => (await import('./providers/compatible/connector')).compatibleConnector },
];

export function registerChatConnector(entry: ConnectorEntry) {
  const at = entries.findIndex((e) => e.id === entry.id);
  if (at >= 0) entries[at] = entry;
  else entries.push(entry);
}

/** Every registered service's connector, in menu order. */
export async function loadConnectors(env: ConnectorEnv): Promise<ChatConnector[]> {
  const sorted = [...entries].sort((a, b) => a.order - b.order);
  const made = await Promise.all(sorted.map(async (e) => (await e.load())(env)));
  return made;
}

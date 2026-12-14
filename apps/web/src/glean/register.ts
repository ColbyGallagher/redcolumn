import { registerChatConnector } from '../chat/registry';

/**
 * Adds Glean to the Chat panel's services. main.tsx imports this file with one line; deleting
 * that line and this folder removes Glean from the web app (scripts/check-glean-removable.mjs).
 */
registerChatConnector({ id: 'glean', order: 40, load: async () => (await import('./connector')).gleanConnector });

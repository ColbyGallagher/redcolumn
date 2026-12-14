import { msg } from '@nb/i18n';
import { gleanOrigin } from '../../../desktop/src/glean/origin';
import { desktopTransport, type ChatAccount, type ChatConnector, type ConnectorEnv, type SignInField } from '../chat/connector';
import { settings } from '../settings/settings';
import { browserTransport } from './browserTransport';
import { GleanProvider, type GleanAgentType, type GleanTransport } from './glean';

/**
 * Glean in the Chat panel. In the desktop app the main process keeps the token (encrypted) and
 * makes every call (apps/desktop/src/glean/). In a browser the token stays in this tab's memory
 * only and is gone on reload: it is never written to storage a page script could read later.
 */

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

const ID = 'glean';

export function gleanConnector(env: ConnectorEnv): ChatConnector {
  const desktop = env.desktop;
  let current: { account: ChatAccount; transport: GleanTransport } | null = null;
  const instance = (): SignInField => ({ id: 'instance', label: msg('Glean instance'), placeholder: msg('acme, or acme-be.glean.com'), remember: true });

  /** A browser checks the token on the agent list itself, then keeps it for this tab. */
  const useToken = async (values: Readonly<Record<string, string>>): Promise<ChatAccount> => {
    const origin = gleanOrigin(values.instance);
    if (!origin) throw new Error(msg('That is not a Glean instance name or address.'));
    const transport = browserTransport(origin, (values.token ?? '').trim(), env.fetch);
    let status: number;
    try {
      ({ status } = await transport('agents', {}, () => undefined));
      // An instance without the Platform API: ask the older agent list instead.
      if (status === 404) ({ status } = await transport('agents/legacy', {}, () => undefined));
    } catch {
      throw new Error(msg('Glean could not be reached from the browser.'));
    }
    if (status === 401) throw new Error(msg('Glean did not accept that token.'));
    current = { account: { provider: ID, address: origin, method: 'token' }, transport };
    return current.account;
  };

  return {
    id: ID,
    name: 'Glean',
    methods() {
      const token = {
        id: 'token',
        fields: [instance(), { id: 'token', label: msg('Glean API token'), secret: true }],
        submit: msg('Sign in with token'),
        switchLabel: msg('Use a token instead'),
      };
      // In a browser a token is the only way in.
      if (!desktop) return [token];
      return [{ id: 'browser', fields: [instance()], submit: msg('Sign in with Glean'), busy: msg('Finish signing in in your browser…'), switchLabel: msg('Sign in with Glean instead') }, token];
    },
    note: () =>
      desktop
        ? msg('The sign-in is kept encrypted on this computer. Glean only sees what you ask and what its tools read from the open drawings.')
        : msg('In a browser the token is kept only until this tab closes. Glean answers only its own websites, so this works through the desktop app or a proxy.'),
    account: async () => (desktop ? desktop.account(ID) : (current?.account ?? null)),
    signIn: async (method, values) => {
      if (!desktop) return useToken(values);
      if (method === 'browser') return desktop.browse(ID, { instance: values.instance ?? '' });
      const result = await desktop.connect(ID, { instance: values.instance ?? '', token: values.token ?? '' });
      if ('error' in result) throw new Error(result.error);
      return result;
    },
    signOut: async () => {
      if (desktop) await desktop.signOut(ID);
      current = null;
    },
    provider: () => {
      const transport: GleanTransport = desktop ? (desktopTransport(desktop, ID) as GleanTransport) : (current?.transport ?? (async () => ({ status: 401, retryAfter: null })));
      return new GleanProvider(transport, { agentType: agentTypeLabel }, { maxAgents: () => settings.get().chatMaxAgents });
    },
    groups: () => [
      { key: 'modes', label: msg('Glean assistant') },
      { key: 'agents', label: msg('Your agents') },
    ],
    defaultModel: () => 'AUTO',
  };
}

import { msg } from '@nb/i18n';
import type { ChatConnector, ConnectorEnv } from '../../connector';
import { keyConnector } from '../keyConnector';
import { CLAUDE_DEFAULT_MODEL, ClaudeProvider } from './claude';

/** Claude, with an Anthropic API key (console.anthropic.com). */
export function claudeConnector(env: ConnectorEnv): ChatConnector {
  return keyConnector(env, {
    id: 'claude',
    name: () => 'Claude',
    fields: () => [
      // i18n-ignore: the start of an Anthropic key, not words
      { id: 'key', label: msg('Anthropic API key'), secret: true, placeholder: 'sk-ant-…' },
      // i18n-ignore: an address, not words
      { id: 'address', label: msg('API address (optional)'), optional: true, placeholder: 'https://api.anthropic.com/v1', remember: true },
    ],
    makeProvider: (transport) => new ClaudeProvider(transport),
    defaultModel: () => CLAUDE_DEFAULT_MODEL,
    groups: () => [
      { key: 'models', label: msg('Claude models') },
      { key: 'more', label: msg('More models') },
    ],
  });
}

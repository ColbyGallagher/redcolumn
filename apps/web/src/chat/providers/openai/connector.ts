import { msg } from '@nb/i18n';
import type { ChatConnector, ConnectorEnv } from '../../connector';
import { keyConnector } from '../keyConnector';
import { OPENAI_DEFAULT_MODEL, OpenAIProvider } from './openai';

/** ChatGPT's models, with an OpenAI API key (platform.openai.com). */
export function openaiConnector(env: ConnectorEnv): ChatConnector {
  return keyConnector(env, {
    id: 'openai',
    name: () => 'ChatGPT',
    fields: () => [
      // i18n-ignore: the start of an OpenAI key, not words
      { id: 'key', label: msg('OpenAI API key'), secret: true, placeholder: 'sk-…' },
      // i18n-ignore: an address, not words
      { id: 'address', label: msg('API address (optional)'), optional: true, placeholder: 'https://api.openai.com/v1', remember: true },
    ],
    makeProvider: (transport) => new OpenAIProvider(transport, { id: 'openai', name: 'OpenAI', filterModels: true }),
    defaultModel: () => OPENAI_DEFAULT_MODEL,
    groups: () => [{ key: 'models', label: msg('OpenAI models') }],
  });
}

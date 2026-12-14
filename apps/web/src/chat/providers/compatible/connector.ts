import { msg } from '@nb/i18n';
import type { ChatConnector, ConnectorEnv } from '../../connector';
import { keyConnector } from '../keyConnector';
import { OpenAIProvider } from '../openai/openai';

/**
 * Any server that speaks OpenAI's Chat Completions API: OpenRouter (Hermes and many others),
 * Ollama, LM Studio, vLLM. Tools go as tool definitions; a server that refuses them gets the
 * text tool loop instead (chat/textToolLoop.ts). Pictures are not sent: many such models take none.
 */
export function compatibleConnector(env: ConnectorEnv): ChatConnector {
  return keyConnector(env, {
    id: 'compatible',
    name: () => msg('OpenAI-compatible server'),
    fields: () => [
      // i18n-ignore: an address, not words
      { id: 'address', label: msg('Server address'), placeholder: 'http://localhost:11434/v1', remember: true },
      // i18n-ignore: a model name, not words
      { id: 'model', label: msg('Model'), placeholder: 'nousresearch/hermes-4-70b', remember: true, optional: true },
      { id: 'key', label: msg('API key (optional)'), secret: true, optional: true },
    ],
    makeProvider: (transport, account) => new OpenAIProvider(transport, { id: 'compatible', name: account.address, images: false, fallbackToText: true, ...(account.model ? { extraModel: account.model } : {}) }),
    defaultModel: (account) => account.model ?? '',
    groups: () => [{ key: 'models', label: msg('Models on this server') }],
  });
}

import pino, { type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from './config.ts';

// An invite token is a bearer credential. It appears in URLs as /api/invites/<token>, and in links
// shaped /invite/<token> or ?invite=<token>. A join link (redcolumn://join/?…&t=<token>) holds one
// too: in a logged message or request path, the rest of the line after `join` is dropped, so no order
// or spelling of its parameters lets one through. Join links go first: one can follow /invite/ or
// ?invite=, which would otherwise take only its `redcolumn:`. The expression is the desktop app's
// (apps/desktop/src/joinLink.ts), linear in the length of the text.
const JOIN_LINK = /(redcolumn(?::|%(?:25)*3a)(?:\/|%(?:25)*2f)+(?:(?:(?!%(?:25)*2f)[^\s/?#])*(?:@|%(?:25)*40))?join)[^\r\n]+/gi;
const INVITE_TOKEN_IN_URL = /(\/(?:api\/invites|invite)\/|[?&]invite=)[^/?#&\s'"]+/gi;

export function redactInviteTokens(text: string): string {
  return text.replace(JOIN_LINK, '$1[REDACTED]').replace(INVITE_TOKEN_IN_URL, '$1[REDACTED]');
}

/** The part of a Fastify request that its request log records. */
interface LoggedRequest {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

/** Fastify's default `req` serializer, stripping query strings, dynamic resource ids, and invite tokens. */
function serializeRequest(req: LoggedRequest) {
  let url = req.url;
  if (typeof url === 'string') {
    const qIndex = url.indexOf('?');
    const query = qIndex >= 0 ? url.slice(qIndex) : '';
    const pathname = (qIndex >= 0 ? url.slice(0, qIndex) : url)
      .replace(/\/items\/[^/]+\/[^/]+$/, '/items/:kind/:id')
      .replace(/\/assets\/[^/]+$/, '/assets/:sha256');
    const redactedQuery = /[?&]invite=/i.test(query) ? '?invite=[REDACTED]' : '';
    url = redactInviteTokens(pathname) + redactedQuery;
  }
  return {
    method: req.method,
    url,
    version: req.headers?.['accept-version'],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

export function createLogger(level: LogLevel = 'info', destination?: DestinationStream): Logger {
  const options: pino.LoggerOptions = {
    level,
    base: { service: 'redcolumn-server' },
    // Fastify lets a logger instance's serializers override its own.
    serializers: { req: serializeRequest },
    hooks: {
      // Some messages quote the URL, such as Fastify's "Route GET:<url> not found".
      logMethod(args, method) {
        const masked = args.map((arg: unknown) => (typeof arg === 'string' ? redactInviteTokens(arg) : arg));
        method.apply(this, masked as Parameters<typeof method>);
      },
    },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["sec-websocket-protocol"]',
        'res.headers["set-cookie"]',
        'req.body.password',
        'req.body.refresh_token',
        'req.body.code_verifier',
        'password',
        'passwordHash',
        'token',
        'refresh_token',
        'access_token',
        'code_verifier',
        'challenge_token',
        'invite_token',
        '*.password',
        '*.passwordHash',
        '*.password_hash',
        '*.token',
        '*.refresh_token',
        '*.access_token',
        '*.code_verifier',
        '*.challenge_token',
        '*.invite_token',
      ],
      censor: '[REDACTED]',
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

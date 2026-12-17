import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export interface SmtpConfig {
  host: string;
  port: number;
  user: string | null;
  pass: string | null;
  from: string;
  /** `true` for implicit TLS (port 465), `false` for STARTTLS/plain (e.g. port 587). */
  secure: boolean;
}

export interface OutboundEmail {
  to: string;
  subject: string;
  text: string;
}

export interface EmailTransport {
  send(email: OutboundEmail): void | Promise<void>;
}

/** In-memory transport for tests that captures every outbound email verbatim. */
export class InMemoryEmailTransport implements EmailTransport {
  private readonly sent: OutboundEmail[] = [];

  send(email: OutboundEmail): void {
    this.sent.push({ ...email });
  }

  all(): readonly OutboundEmail[] {
    return this.sent;
  }

  forRecipient(email: string): OutboundEmail[] {
    const lower = email.toLowerCase();
    return this.sent.filter((m) => m.to.toLowerCase() === lower);
  }

  clear(): void {
    this.sent.length = 0;
  }
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeAddress(address: string): string {
  const cleaned = sanitizeHeaderValue(address).replace(/[<>]/g, '');
  if (!cleaned || /\s/.test(cleaned) || !cleaned.includes('@')) {
    throw new Error(`Invalid SMTP email address: "${address}"`);
  }
  return cleaned;
}

function dotStuffBody(text: string): string {
  const normalized = text.replace(/\r\n|\r|\n/g, '\r\n');
  return normalized.replace(/(^|\r\n)\./g, '$1..');
}

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

export function formatRfc5322Message(input: {
  from: string;
  to: string;
  subject: string;
  text: string;
  date?: Date;
  messageId?: string;
}): string {
  const from = sanitizeHeaderValue(input.from);
  const to = sanitizeAddress(input.to);
  const subject = sanitizeHeaderValue(input.subject);
  const date = (input.date ?? new Date()).toUTCString();
  const domain = from.includes('@') ? from.split('@')[1]!.replace(/[^A-Za-z0-9.-]/g, '') || 'localhost' : 'localhost';
  const messageId = input.messageId ?? `<${randomUUID()}@${domain}>`;
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${dotStuffBody(input.text)}`;
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpSocketReader {
  private buffer = '';
  private socket: net.Socket | tls.TLSSocket;
  private pending: {
    resolve: (res: SmtpResponse) => void;
    reject: (err: Error) => void;
    lines: string[];
  } | null = null;
  private closedError: Error | null = null;
  private readonly onDataBound: (chunk: Buffer) => void;
  private readonly onErrorBound: (err: Error) => void;
  private readonly onCloseBound: () => void;
  private readonly onTimeoutBound: () => void;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.onDataBound = (chunk) => this.onData(chunk);
    this.onErrorBound = (err) => this.fail(err);
    this.onCloseBound = () => this.fail(new Error('SMTP connection closed unexpectedly'));
    this.onTimeoutBound = () => {
      const err = new Error('SMTP command timed out');
      this.fail(err);
      this.socket.destroy(err);
    };
    this.attach(socket);
  }

  private attach(socket: net.Socket | tls.TLSSocket): void {
    socket.on('data', this.onDataBound);
    socket.on('error', this.onErrorBound);
    socket.on('close', this.onCloseBound);
    socket.on('timeout', this.onTimeoutBound);
  }

  detach(): void {
    this.socket.off('data', this.onDataBound);
    this.socket.off('error', this.onErrorBound);
    this.socket.off('close', this.onCloseBound);
    this.socket.off('timeout', this.onTimeoutBound);
  }

  replaceSocket(next: net.Socket | tls.TLSSocket): void {
    this.detach();
    this.buffer = '';
    this.socket = next;
    this.attach(next);
  }

  private fail(err: Error): void {
    if (this.closedError) return;
    this.closedError = err;
    const pending = this.pending;
    this.pending = null;
    pending?.reject(err);
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    this.drain();
  }

  private drain(): void {
    if (!this.pending) return;
    while (true) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx === -1) return;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      if (line.length < 3 || !/^\d{3}/.test(line)) {
        const pending = this.pending;
        this.pending = null;
        pending.reject(new Error(`Malformed SMTP response line: "${line}"`));
        return;
      }
      this.pending.lines.push(line);
      const sep = line[3];
      if (sep === ' ' || sep === undefined) {
        const code = Number(line.slice(0, 3));
        const pending = this.pending;
        this.pending = null;
        pending.resolve({ code, lines: pending.lines });
        return;
      }
    }
  }

  readResponse(): Promise<SmtpResponse> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise<SmtpResponse>((resolve, reject) => {
      this.pending = { resolve, reject, lines: [] };
      this.drain();
    });
  }

  async command(line: string, expectedCodes: readonly number[]): Promise<SmtpResponse> {
    if (this.closedError) throw this.closedError;
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${line}\r\n`, 'utf8', (err) => (err ? reject(err) : resolve()));
    });
    const res = await this.readResponse();
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP command failed with ${res.code}: ${res.lines.join(' | ')}`);
    }
    return res;
  }
}

function connectSocket(config: SmtpConfig, timeoutMs: number): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host, rejectUnauthorized: true })
      : net.connect({ host: config.host, port: config.port });

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onTimeout = () => {
      cleanup();
      socket.destroy(new Error('SMTP connection timed out'));
      reject(new Error('SMTP connection timed out'));
    };
    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const cleanup = () => {
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      socket.off('connect', onConnect);
      socket.off('secureConnect', onConnect);
    };

    socket.setTimeout(timeoutMs);
    socket.once('error', onError);
    socket.once('timeout', onTimeout);
    socket.once(config.secure ? 'secureConnect' : 'connect', onConnect);
  });
}

function upgradeStartTls(socket: net.Socket, host: string, timeoutMs: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({ socket, servername: host, rejectUnauthorized: true });
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onTimeout = () => {
      cleanup();
      tlsSocket.destroy(new Error('SMTP STARTTLS handshake timed out'));
      reject(new Error('SMTP STARTTLS handshake timed out'));
    };
    const onSecureConnect = () => {
      cleanup();
      resolve(tlsSocket);
    };
    const cleanup = () => {
      tlsSocket.off('error', onError);
      tlsSocket.off('timeout', onTimeout);
      tlsSocket.off('secureConnect', onSecureConnect);
    };

    tlsSocket.setTimeout(timeoutMs);
    tlsSocket.once('error', onError);
    tlsSocket.once('timeout', onTimeout);
    tlsSocket.once('secureConnect', onSecureConnect);
  });
}

/**
 * Zero-dependency SMTP sender using Node's built-in `node:net` and `node:tls`.
 * Supports implicit TLS (`secure: true`, port 465), STARTTLS (`secure: false`), and AUTH PLAIN.
 */
export async function sendSmtpEmail(
  config: SmtpConfig,
  email: OutboundEmail,
  options: { timeoutMs?: number; ehloDomain?: string } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const ehloDomain = (options.ehloDomain ?? 'redcolumn.local').replace(/[\r\n\s]/g, '') || 'redcolumn.local';
  const fromAddr = sanitizeAddress(config.from);
  const toAddr = sanitizeAddress(email.to);
  const payload = formatRfc5322Message({
    from: config.from,
    to: toAddr,
    subject: email.subject,
    text: email.text,
  });

  let socket = await connectSocket(config, timeoutMs);
  const reader = new SmtpSocketReader(socket);

  try {
    const greeting = await reader.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting ${greeting.code}: ${greeting.lines.join(' | ')}`);
    }

    let ehlo = await reader.command(`EHLO ${ehloDomain}`, [250]);
    let tlsActive = config.secure;

    if (!config.secure && ehlo.lines.some((line) => /\bSTARTTLS\b/i.test(line))) {
      await reader.command('STARTTLS', [220]);
      reader.detach();
      socket = await upgradeStartTls(socket as net.Socket, config.host, timeoutMs);
      reader.replaceSocket(socket);
      tlsActive = true;
      ehlo = await reader.command(`EHLO ${ehloDomain}`, [250]);
    }

    if (config.user !== null && config.pass !== null) {
      if (!tlsActive && !isLoopbackHost(config.host)) {
        throw new Error('Refusing SMTP AUTH PLAIN over unencrypted connection to non-loopback host (STARTTLS unavailable)');
      }
      const token = Buffer.from(`\0${config.user}\0${config.pass}`, 'utf8').toString('base64');
      await reader.command(`AUTH PLAIN ${token}`, [235]);
    }

    await reader.command(`MAIL FROM:<${fromAddr}>`, [250]);
    await reader.command(`RCPT TO:<${toAddr}>`, [250, 251]);
    await reader.command('DATA', [354]);
    await reader.command(`${payload}\r\n.`, [250]);
    await reader.command('QUIT', [221]).catch(() => undefined);
  } finally {
    reader.detach();
    socket.destroy();
  }
}

export function createSmtpTransport(config: SmtpConfig): EmailTransport {
  return {
    send: (email) => sendSmtpEmail(config, email),
  };
}

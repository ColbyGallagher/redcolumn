// A pg client that signs in with SCRAM-SHA-256 and nothing else. pg answers whatever it is asked, so a
// program that took over the database's port could ask for the password in clear text, or accept the
// connection without asking and be sent the queries. SCRAM never sends the password, and its last
// message proves that the other end knows it too.
//
// This overrides methods pg does not document. scramClient.test.ts fails if an upgrade changes them.
import pg from 'pg';

export const SIGN_IN_REFUSED = 'sign_in_refused';

interface Stream {
  emit(event: string, ...args: unknown[]): boolean;
  destroy(): void;
}

interface Connection {
  emit(event: string, ...args: unknown[]): boolean;
  attachListeners(stream: Stream): void;
  stream: Stream;
}

interface ClientInternals {
  _connecting: boolean;
  saslSession: unknown;
  connection: Connection;
  on(event: 'error', listener: () => void): void;
  _handleAuthSASL(msg: unknown): void;
  _handleAuthCleartextPassword(msg: unknown): void;
  _handleAuthMD5Password(msg: unknown): void;
  _handleAuthSASLFinal(msg: unknown): void;
  _handleReadyForQuery(msg: unknown): void;
}

const Base = pg.Client as unknown as new (config?: string | pg.ClientConfig) => ClientInternals;

/** `onRefused` is told once of each client's refusal, with why: the message holds no secret. */
export function scramClient(onRefused: (reason: Error) => void = () => {}): typeof pg.Client {
  class ScramClient extends Base {
    private proved = false;
    private refused = false;
    private checking = false;
    private reason: Error | undefined;

    constructor(config?: string | pg.ClientConfig) {
      super(config);
      // pg-pool takes its listener off a client while it is checked out, and a connection that fails
      // then would be an uncaughtException. The query under way, or the next one, fails instead.
      this.on('error', () => {});
      const connection = this.connection;
      // pg's own refusals of what the database sends, such as a wrong server signature, carry no code.
      const report = connection.emit;
      connection.emit = (event, ...args) => {
        if (event === 'error' && this.checking) {
          this.reason = Object.assign(args[0] as Error, { code: SIGN_IN_REFUSED });
        }
        return report.call(connection, event, ...args);
      };
      const attach = connection.attachListeners;
      // pg reads what arrives in a 'data' listener and throws there for an authentication code it does
      // not know, which would end the process.
      connection.attachListeners = (stream) => {
        const emit = stream.emit;
        stream.emit = (event, ...args) => {
          try {
            return emit.call(stream, event, ...args);
          } catch (err) {
            if (event !== 'data' || !this._connecting) throw err;
            this.refuse();
            return true;
          }
        };
        attach.call(connection, stream);
      };
    }

    private refuse(): void {
      const err = Object.assign(new Error('The database asked for a sign-in other than SCRAM-SHA-256'), {
        code: SIGN_IN_REFUSED,
      });
      this.connection.emit('error', err);
      this.connection.stream.destroy();
      if (this.refused) return;
      this.refused = true;
      onRefused(this.reason ?? err);
    }

    /** Runs one of pg's steps of the sign-in, marking what it refuses. */
    private check(step: () => void): void {
      this.checking = true;
      try {
        step();
      } finally {
        this.checking = false;
      }
    }

    override _handleAuthSASL(msg: unknown): void {
      this.check(() => super._handleAuthSASL(msg));
      // pg could not start SCRAM: the database offered only mechanisms it does not know.
      if (this.reason) this.refuse();
    }

    override _handleAuthCleartextPassword(): void {
      this.refuse();
    }

    override _handleAuthMD5Password(): void {
      this.refuse();
    }

    override _handleAuthSASLFinal(msg: unknown): void {
      // pg would read a session it never made.
      if (!this.saslSession) return this.refuse();
      this.check(() => super._handleAuthSASLFinal(msg));
      // Cleared only once the database's signature has been checked.
      if (this.saslSession === null) this.proved = true;
      else this.refuse();
    }

    override _handleReadyForQuery(msg: unknown): void {
      if (this._connecting && !this.proved) return this.refuse();
      super._handleReadyForQuery(msg);
    }
  }
  return ScramClient as unknown as typeof pg.Client;
}

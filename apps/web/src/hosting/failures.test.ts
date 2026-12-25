import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { failureReason, HOST_FAILURE_CODES } from './failures.ts';

// The codes are read from the desktop app's source: the web app may not import it.
const source = (file: string) =>
  readFileSync(new URL(`../../../desktop/src/host/${file}`, import.meta.url), 'utf8')
    .replace(/\r/g, '')
    // Comments can hold semicolons and quotes.
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

/** The body of `export type <name> = ...;`: its quoted codes and the other code types it names. */
function union(file: string, name: string): { literals: string[]; types: string[] } {
  const text = source(file);
  const head = `export type ${name} =`;
  const at = text.indexOf(head);
  assert.ok(at >= 0, `${name} in ${file}`);
  const body = text.slice(at + head.length, text.indexOf(';', at));
  // `Exclude<ServerFailureCode, 'port_in_use'>` names a code it leaves out.
  const literals = [...body.replace(/Exclude<[^>]*>/g, '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
  const types = [...body.matchAll(/\b[A-Z]\w+Code\b/g)].map((m) => m[0]);
  return { literals, types };
}

function controllerCodes(): string[] {
  const own = union('controller.ts', 'HostFailureCode');
  // A new kind of code added to the union must be read here too.
  assert.deepEqual([...own.types].sort(), ['ComponentErrorCode', 'HostErrorCode', 'ServerFailureCode']);
  // The server's `port_in_use` is left out of the controller's union, and is HostErrorCode's anyway.
  return [...new Set([...own.literals, ...union('config.ts', 'HostErrorCode').literals, ...union('download.ts', 'ComponentErrorCode').literals, ...union('server.ts', 'ServerFailureCode').literals])];
}

test('every failure the controller can report has its own plain reason, and no others are listed', () => {
  const codes = controllerCodes();
  assert.ok(codes.length > 60, `read only ${codes.length} codes`);
  assert.deepEqual([...HOST_FAILURE_CODES].sort(), codes.sort());
});

test('no reason uses the words a person should not have to know', () => {
  for (const code of HOST_FAILURE_CODES) {
    const reason = failureReason(code);
    assert.ok(reason.length > 10, code);
    assert.doesNotMatch(reason, /certificate|postgres|\bports?\b|daemon/i, code);
  }
});

test('a code this version does not know still gets a reason', () => {
  assert.equal(failureReason('something_new'), failureReason('unexpected'));
  assert.equal(failureReason('toString'), failureReason('unexpected'));
});

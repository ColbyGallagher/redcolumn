import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { describe, it } from 'node:test';
import { connectionLimit, throttled } from './connectionLimit.ts';

const from = (remoteAddress: string) => Object.assign(new EventEmitter(), { remoteAddress }) as unknown as Socket;

describe('the limit on connections', () => {
  function limit() {
    let refused = 0;
    const admit = connectionLimit({ perAddress: 2, total: 7, onRefused: () => refused++ });
    const open = (address: string) => {
      const socket = from(address);
      return { socket, kept: admit(socket) };
    };
    return { open, refused: () => refused };
  }

  it('closes the newest from an address that holds its share, until one of them closes', () => {
    const { open, refused } = limit();
    const [first, second, third] = [open('192.0.2.7'), open('192.0.2.7'), open('192.0.2.7')];
    assert.deepEqual([first.kept, second.kept, third.kept], [true, true, false]);
    assert.equal(refused(), 1);
    assert.ok(open('192.0.2.8').kept);
    first.socket.emit('close');
    assert.ok(open('192.0.2.7').kept);
    assert.ok(!open('192.0.2.7').kept);
  });

  it('keeps room for this machine when others hold all they may', () => {
    const { open } = limit();
    // Seven in all, two of them kept for this machine.
    for (const address of ['192.0.2.1', '192.0.2.2', '2001:db8::1']) {
      open(address);
      open(address);
    }
    assert.ok(!open('192.0.2.4').kept);
    for (const address of ['127.0.0.1', '::1']) assert.ok(open(address).kept, address);
    assert.ok(!open('::ffff:127.0.0.1').kept, 'the total still holds');
  });

  it('gives this machine no limit per address', () => {
    const { open } = limit();
    for (let i = 0; i < 7; i++) assert.ok(open('127.0.0.1').kept, String(i));
    assert.ok(!open('127.0.0.1').kept);
  });

  it('runs what it is given at most once a minute', () => {
    let at = 0;
    let runs = 0;
    const log = throttled(60_000, () => runs++, () => at);
    log();
    log();
    at = 59_999;
    log();
    assert.equal(runs, 1);
    at = 60_000;
    log();
    assert.equal(runs, 2);
  });
});

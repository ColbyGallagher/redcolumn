import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { describe, it } from 'node:test';
import { connectionLimit, throttled } from './connectionLimit.ts';

const from = (remoteAddress: string) => Object.assign(new EventEmitter(), { remoteAddress }) as unknown as Socket;

describe('the limit on connections', () => {
  function limit() {
    const refused: string[] = [];
    const admit = connectionLimit({ perAddress: 2, total: 7, onRefused: (address) => void refused.push(address) });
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
    assert.deepEqual(refused(), ['192.0.2.7']);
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

  it('counts the addresses of one IPv6 /64 together, global or private', () => {
    for (const prefix of ['2001:db8:1:2', 'fd00:db8:1:2']) {
      const { open } = limit();
      assert.ok(open(`${prefix}::1`).kept);
      assert.ok(open(`${prefix}:ffff:ffff:ffff:ffff`).kept);
      assert.ok(!open(`${prefix}:abcd::9`).kept, prefix);
    }
    const { open } = limit();
    open('2001:db8::1');
    open('2001:0db8:0:0:1::');
    assert.ok(!open('2001:db8::2').kept, 'written in another way');
    assert.ok(open('2001:db8:0:1::1').kept, 'the next /64');
  });

  it('counts an IPv4 address mapped into IPv6 as that address, and link-local ones one by one', () => {
    const { open } = limit();
    assert.ok(open('::ffff:192.0.2.9').kept);
    assert.ok(open('192.0.2.9').kept);
    assert.ok(!open('::ffff:192.0.2.9').kept);
    assert.ok(open('::ffff:192.0.2.10').kept, 'not one /64 with the other mapped ones');
    for (const address of ['fe80::1%eth0', 'fe80::2%eth0']) assert.ok(open(address).kept, address);
  });

  it('gives this machine no limit per address', () => {
    const { open } = limit();
    for (let i = 0; i < 7; i++) assert.ok(open('127.0.0.1').kept, String(i));
    assert.ok(!open('127.0.0.1').kept);
  });

  it('runs what it is given at most once a minute', () => {
    let at = 0;
    const runs: string[] = [];
    const log = throttled(60_000, (address: string) => void runs.push(address), () => at);
    log('a');
    log('b');
    at = 59_999;
    log('c');
    assert.deepEqual(runs, ['a']);
    at = 60_000;
    log('d');
    assert.deepEqual(runs, ['a', 'd']);
  });
});

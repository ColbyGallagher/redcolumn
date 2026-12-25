import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildJoinLink } from '../../web/src/connect/joinLink.ts';
import { isJoinLink, joinLinkArguments, JoinLinkInbox, parseJoinLink, redactJoinLinks, type JoinLinkProblem, type JoinLinkResult } from './joinLink';
import { linkArguments } from './links';
import { OpenFileRouter } from './open-file';
import { parseHostAddress } from './pins';

const HOST_ID = 'A1b2C3d4E5f6G7h8I9j0_-KlMnOpQrStUvWxYz01234';
const TOKEN = 'fictional_invite-token.1';
const ADDRESS = 'studio-pc:47321';
const link = (change: { v?: string; k?: string; a?: string; t?: string } = {}) => {
  const p = { v: '1', k: HOST_ID, a: ADDRESS, t: TOKEN, ...change };
  return `redcolumn://join/?v=${p.v}&k=${p.k}&a=${p.a}&t=${p.t}`;
};

const reasonOf = (value: string): JoinLinkProblem | 'accepted' => {
  const result = parseJoinLink(value);
  return result.ok ? 'accepted' : result.reason;
};

test('a link is read into the host, its addresses and the token', () => {
  const addresses = 'Studio-PC:47321,studio-pc.local:47321,192.168.1.20:47321';
  assert.deepEqual(parseJoinLink(link({ a: addresses })), {
    ok: true,
    link: { hostId: HOST_ID, addresses: ['studio-pc:47321', 'studio-pc.local:47321', '192.168.1.20:47321'], token: TOKEN },
  });
  assert.equal(reasonOf(link().replace('join/?', 'join?')), 'accepted');
  assert.equal(reasonOf(link().replace('redcolumn:', 'RedColumn:')), 'accepted');
  assert.equal(reasonOf(`redcolumn://join/?t=${TOKEN}&a=${ADDRESS}&k=${HOST_ID}&v=1`), 'accepted');
  for (const a of ['10.0.0.1:1024', '172.16.0.1:65535', '172.31.255.255:47321', 'pc:47321'])
    assert.equal(reasonOf(link({ a })), 'accepted', a);
});

test('hostile and malformed links are refused, each with its reason', () => {
  const nine = Array.from({ length: 9 }, (_, i) => `10.0.0.${i + 1}:47321`);
  const cases: [string, JoinLinkProblem][] = [
    ['', 'not-join-link'],
    ['https://join/?v=1', 'not-join-link'],
    ['redcolumn://markup/?doc=a&markup=b', 'not-join-link'],
    ['redcolumn://joinus/?v=1', 'not-join-link'],
    ['redcolumn://join.example.com/?v=1', 'not-join-link'],
    [` ${link()}`, 'not-join-link'],
    [`${link()}&x=${'y'.repeat(2000)}`, 'too-long'],
    [link({ t: 'a'.repeat(5000) }), 'too-long'],
    [`${link()} `, 'characters'],
    [`${link()}\n`, 'characters'],
    [link({ a: 'studio\t-pc:47321' }), 'characters'],
    [link({ t: `${TOKEN}\u0000` }), 'characters'],
    [link({ a: 'studio-pc%3A47321' }), 'characters'],
    [link({ t: 'fictional%2Dtoken' }), 'characters'],
    // A Cyrillic "о", and the Kelvin sign, which lower-cases to "k".
    [link({ a: 'studi\u043e-pc:47321' }), 'characters'],
    [link({ a: '\u212a-pc:47321' }), 'characters'],
    [link().replace('//join', '//JOIN'), 'form'],
    [link().replace('//join', '//user@join'), 'form'],
    [link().replace('//join', '//user:pass@join'), 'form'],
    [link().replace('//join', '//join:8080'), 'form'],
    [link().replace('join/', 'join/path'), 'form'],
    [link().replace('join/', 'join//'), 'form'],
    ['redcolumn://join', 'form'],
    ['redcolumn://join/', 'form'],
    [`${link()}#x`, 'form'],
    [`${link()}&`, 'form'],
    [`${link()}&flag`, 'form'],
    [`${link()}&=1`, 'form'],
    [`${link()}&v=1`, 'repeated-parameter'],
    [`${link()}&t=${TOKEN}`, 'repeated-parameter'],
    [`${link()}&a=10.0.0.1:47321`, 'repeated-parameter'],
    [link({ v: '2' }), 'version'],
    [`${link({ v: '2' })}&new=1`, 'version'],
    [link({ v: '01' }), 'version'],
    [link({ v: '' }), 'version'],
    [`${link()}&name=x`, 'unknown-parameter'],
    [`${link()}&V=1`, 'unknown-parameter'],
    [`redcolumn://join/?k=${HOST_ID}&a=${ADDRESS}&t=${TOKEN}`, 'missing-parameter'],
    [`redcolumn://join/?v=1&a=${ADDRESS}&t=${TOKEN}`, 'missing-parameter'],
    [`redcolumn://join/?v=1&k=${HOST_ID}&t=${TOKEN}`, 'missing-parameter'],
    [`redcolumn://join/?v=1&k=${HOST_ID}&a=${ADDRESS}`, 'missing-parameter'],
    [link({ k: '' }), 'host-id'],
    [link({ k: HOST_ID.slice(1) }), 'host-id'],
    [link({ k: `${HOST_ID}A` }), 'host-id'],
    [link({ k: `${HOST_ID.slice(1)}=` }), 'host-id'],
    [link({ a: nine.join(',') }), 'addresses'],
    [link({ t: '' }), 'token'],
    [link({ t: 'short' }), 'token'],
    [link({ t: 'a'.repeat(257) }), 'token'],
    [link({ t: 'fictional/token' }), 'token'],
    [link({ t: 'fictional+token' }), 'token'],
    [link({ t: 'fictional=token' }), 'token'],
  ];
  for (const a of [
    '',
    ',',
    `${ADDRESS},`,
    `,${ADDRESS}`,
    `${ADDRESS},${ADDRESS}`,
    `${ADDRESS},STUDIO-PC:47321`,
    'studio-pc',
    'studio-pc:',
    ':47321',
    'studio-pc:80',
    'studio-pc:1023',
    'studio-pc:65536',
    'studio-pc:047321',
    'studio-pc:47321:47321',
    'studio-pc:47321/x',
    'user@studio-pc:47321',
    'example.com:47321',
    'studio-pc.local.example.com:47321',
    'studio-pc.locale:47321',
    'studio-pc.:47321',
    'localhost:47321',
    'a.localhost:47321',
    '127.0.0.1:47321',
    '127.0.0.2:47321',
    '0.0.0.0:47321',
    '8.8.8.8:47321',
    '100.64.0.1:47321',
    '169.254.1.1:47321',
    '172.32.0.1:47321',
    '192.169.0.1:47321',
    '010.0.0.1:47321',
    '10.1:47321',
    '167772161:47321',
    '0x0a000001:47321',
    '[::1]:47321',
    '[fd00::1]:47321',
    '::1:47321',
    '-pc:47321',
    // One bad address spoils a list of good ones.
    `${ADDRESS},example.com:47321`,
  ])
    cases.push([link({ a }), 'addresses']);
  for (const [value, reason] of cases) assert.equal(reasonOf(value), reason, JSON.stringify(value.slice(0, 200)));
});

test('a refusal holds nothing of the link', () => {
  const result = parseJoinLink(`${link()}&name=secret-name`);
  assert.deepEqual(result, { ok: false, reason: 'unknown-parameter' });
});

test('join links and comment links are told apart on a command line', () => {
  const comment = 'redcolumn://markup/?doc=a&markup=b';
  const argv = ['C:\\Program Files\\redcolumn\\redcolumn.exe', '--allow-file-access', comment, link(), 'redcolumn://join/?v=9'];
  assert.deepEqual(joinLinkArguments(argv).map((r) => (r.ok ? 'ok' : r.reason)), ['ok', 'version']);
  assert.deepEqual(linkArguments(argv), [{ doc: 'a', markup: 'b', name: '' }]);
  assert.equal(isJoinLink(comment), false);
});

const tokenOf = (result: JoinLinkResult) => (result.ok ? result.link.token : result.reason);
const argvFor = (token: string) => ['redcolumn.exe', link({ t: token })];
const BAD = 'redcolumn://join/?v=9';

test('a link that arrives before anyone listens (a cold start) waits, and is passed on once', () => {
  const inbox = new JoinLinkInbox();
  const seen: string[] = [];
  inbox.receive(argvFor('first-token'));
  inbox.receive(argvFor('second-token'));
  inbox.receive([BAD]);
  inbox.receive(['redcolumn.exe', 'redcolumn://markup/?doc=a&markup=b']);
  const stop = inbox.listen((r) => seen.push(tokenOf(r)));
  assert.deepEqual(seen, ['second-token']);
  stop();
  inbox.listen((r) => seen.push(tokenOf(r)));
  assert.deepEqual(seen, ['second-token']);
});

test('a bad link waits when there is no good one, and a good one replaces it', () => {
  const inbox = new JoinLinkInbox();
  const seen: string[] = [];
  inbox.receive([BAD]);
  inbox.listen((r) => seen.push(tokenOf(r)))();
  inbox.receive([BAD]);
  inbox.receive(argvFor('later-token'));
  inbox.listen((r) => seen.push(tokenOf(r)));
  assert.deepEqual(seen, ['version', 'later-token']);
});

test('links to a running app are passed on as they come, one for each command line', () => {
  const inbox = new JoinLinkInbox();
  const seen: string[] = [];
  const stop = inbox.listen((r) => seen.push(tokenOf(r)));
  inbox.receive(argvFor('first-token'));
  inbox.receive([link({ t: 'other-token' }), link({ t: 'last-good-token' }), BAD]);
  inbox.receive([BAD]);
  inbox.receive(['redcolumn.exe']);
  assert.deepEqual(seen, ['first-token', 'last-good-token', 'version']);
  // With the listener gone (its window closed), a link waits again.
  stop();
  inbox.receive(argvFor('kept-token'));
  inbox.listen((r) => seen.push(tokenOf(r)));
  assert.equal(seen.at(-1), 'kept-token');
});

test('a listener that fails does not stop the rest, and its error is not logged', (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const inbox = new JoinLinkInbox();
  inbox.listen(() => {
    throw new Error(link());
  });
  inbox.receive(argvFor(TOKEN));
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(!JSON.stringify(warn.mock.calls[0]!.arguments).includes(TOKEN));
});

test('join links are redacted from text to be logged, and nothing else is', () => {
  for (const value of [link(), link().toUpperCase(), `redcolumn://join?t=${TOKEN}`, `redcolumn%3A%2F%2Fjoin%2F%3Ft%3D${TOKEN}`]) {
    const redacted = redactJoinLinks(`opening "${value}" failed`);
    assert.ok(!redacted.toLowerCase().includes('fictional_invite'), redacted);
    assert.match(redacted, /\[REDACTED\]$/);
  }
  assert.equal(redactJoinLinks(`one ${link()} two\nthree`).split('\n')[1], 'three');
  const other = 'redcolumn://markup/?doc=a&markup=b and C:/drawings/KR-C-101.pdf';
  assert.equal(redactJoinLinks(other), other);
});

test('a token is redacted however the link around it is mangled', () => {
  const t = TOKEN;
  for (const value of [
    `redcolumn://join/?a=x y&t=${t}`,
    `redcolumn://join/?a=x'&t=${t}`,
    `redcolumn://join/?a="x"&t=${t}`,
    `redcolumn://u@join/?t=${t}`,
    `redcolumn://user:pass@join/?t=${t}`,
    `redcolumn%3A%2F%2Fu%40join%3Ft%3D${t}`,
    `redcolumn:/join/?t=${t}`,
    `redcolumn:///join/?t=${t}`,
    `redcolumn%253A%252F%252Fjoin%253Ft%253D${t}`,
    `redcolumn%25253A%25252Fjoin%25253Ft%25253D${t}`,
  ])
    assert.ok(!redactJoinLinks(`opening ${value} failed`).includes(t), value);
});

test('redaction takes time in line with the length of the text', () => {
  const hostile = [
    `redcolumn:${'/'.repeat(100_000)}`,
    `redcolumn%3a${'%2f'.repeat(100_000)}`,
    `redcolumn:/${'redcolumn%3a%2f'.repeat(20_000)}`,
    `redcolumn:/${'a@'.repeat(100_000)}`,
    `redcolumn%${'25'.repeat(100_000)}`,
  ];
  const started = performance.now();
  for (const value of hostile) redactJoinLinks(value);
  // Far more than a linear expression needs, far less than a quadratic one takes.
  assert.ok(performance.now() - started < 2000);
});

/** A clock that only moves when the test moves it. */
function fakeClock() {
  let now = 1000;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    timers,
    now: () => now,
    schedule(run: () => void, ms: number) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    /** Time passes; `fire: false` is a computer that slept, where the timer is late. */
    pass(ms: number, fire = true) {
      now += ms;
      if (!fire) return;
      for (const timer of [...timers].filter((x) => x.at <= now)) {
        timers.delete(timer);
        timer.run();
      }
    },
  };
}

const MINUTE = 60_000;
const passedOn = (inbox: JoinLinkInbox) => {
  const seen: string[] = [];
  inbox.listen((r) => seen.push(tokenOf(r)))();
  return seen;
};

test('a held link is dropped ten minutes after it arrived', () => {
  const clock = fakeClock();
  const inbox = new JoinLinkInbox(clock);
  inbox.receive(argvFor('held-token'));
  clock.pass(10 * MINUTE - 1);
  assert.deepEqual(passedOn(inbox), ['held-token']);
  assert.equal(clock.timers.size, 0, 'a link passed on leaves no timer');

  inbox.receive(argvFor('old-token'));
  clock.pass(10 * MINUTE);
  assert.equal(clock.timers.size, 0);
  assert.deepEqual(passedOn(inbox), []);
  // Also when the timer is late.
  inbox.receive(argvFor('slept-token'));
  clock.pass(10 * MINUTE, false);
  assert.deepEqual(passedOn(inbox), []);
});

test('a newer link gets its own ten minutes, and a refused one extends nothing', () => {
  const clock = fakeClock();
  const inbox = new JoinLinkInbox(clock);
  inbox.receive(argvFor('first-token'));
  clock.pass(6 * MINUTE);
  inbox.receive(argvFor('second-token'));
  clock.pass(6 * MINUTE);
  assert.deepEqual(passedOn(inbox), ['second-token']);
  inbox.receive(argvFor('third-token'));
  clock.pass(6 * MINUTE);
  inbox.receive([BAD]);
  clock.pass(4 * MINUTE);
  assert.deepEqual(passedOn(inbox), []);
});

test('the expiry timer does not keep the app running', (t) => {
  const running = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = running();
  const inbox = new JoinLinkInbox();
  t.after(() => inbox.listen(() => undefined));
  inbox.receive(argvFor(TOKEN));
  assert.equal(running(), before);
});

const source = (name: string) => fs.readFileSync(path.join(import.meta.dirname, name), 'utf8').replace(/\r\n/g, '\n');

test('main.ts hands join links to the inbox as they arrive, the start command line first', () => {
  // main.ts cannot run here, so its wiring is checked as text.
  const main = source('main.ts');
  const lock = main.indexOf('app.requestSingleInstanceLock()');
  const own = main.indexOf('  joinLinks.receive(process.argv);');
  const second = main.indexOf("app.on('second-instance'");
  const openUrl = main.indexOf("app.on('open-url'");
  // Before the listeners, so that a link they bring is newer than the one the app started with.
  assert.ok(lock > 0 && lock < own && own < second && second < openUrl);
  assert.match(main.slice(second, openUrl), /joinLinks\.receive\(argv\);/);
  assert.match(main.slice(openUrl, openUrl + 200), /joinLinks\.receive\(\[url\]\);/);
  // And nowhere else: the start command line, received again later, would replace a newer link.
  assert.equal(main.match(/joinLinks\.receive\(/g)?.length, 3);
});

test('main.ts keeps no join link in its waiting command lines, and logs none from a smoke run', () => {
  const main = source('main.ts');
  assert.match(main, /waitingArgv\.push\(argv\.filter\(\(a\) => !isJoinLink\(a\)\)\)/);
  assert.equal(main.match(/waitingArgv\.push\(/g)?.length, 1);
  const smoke = main.slice(main.indexOf('function smokeTest('));
  assert.match(smoke, /JSON\.stringify\(\{ \.\.\.info, errors: errors\.map\(redactJoinLinks\) \}\)/);
  assert.match(smoke, /console\.error\(redactJoinLinks\(String\(err instanceof Error \? err\.stack : err\)\)\)/);
});

test('a join link given to the open-file router is not logged', (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  new OpenFileRouter(() => false).handle(link());
  const router = new OpenFileRouter(() => true);
  router.handle(link());
  router.start((value) => {
    throw new Error(`cannot open ${value}`);
  });
  assert.equal(warn.mock.callCount(), 2);
  for (const call of warn.mock.calls) assert.ok(!call.arguments.join(' ').includes(TOKEN), call.arguments.join(' '));
});

test('what the web app builds, the desktop app accepts', () => {
  const addresses = ['Studio-PC:47321', 'studio-pc.local:47321', '192.168.1.20:47321'];
  const built = buildJoinLink({ hostId: HOST_ID, addresses, token: TOKEN })!;
  assert.deepEqual(parseJoinLink(built), {
    ok: true,
    link: { hostId: HOST_ID, addresses: ['studio-pc:47321', 'studio-pc.local:47321', '192.168.1.20:47321'], token: TOKEN },
  });
  // Refused and repeated addresses are left out, and no more than eight are used.
  const many = ['example.com:47321', ...addresses, addresses[0]!, ...Array.from({ length: 9 }, (_, i) => `10.0.0.${i}:47321`)];
  const parsed = parseJoinLink(buildJoinLink({ hostId: HOST_ID, addresses: many, token: 'a'.repeat(256) })!);
  assert.ok(parsed.ok);
  assert.equal(parsed.link.addresses.length, 8);
  // The longest it can build is still short enough.
  const long = (n: number) => `${`${'a'.repeat(63)}.`.repeat(3)}${'b'.repeat(50)}${n}.local:47321`;
  const longest = buildJoinLink({ hostId: HOST_ID, addresses: Array.from({ length: 8 }, (_, i) => long(i)), token: 'a'.repeat(256) });
  const fitted = parseJoinLink(longest!);
  assert.ok(fitted.ok, `${longest?.length} characters`);
  assert.equal(fitted.link.addresses[0], long(0).toLowerCase());

  for (const bad of [
    { hostId: 'short', addresses, token: TOKEN },
    { hostId: HOST_ID, addresses: [], token: TOKEN },
    { hostId: HOST_ID, addresses: ['example.com:47321'], token: TOKEN },
    { hostId: HOST_ID, addresses, token: 'a b' },
    { hostId: HOST_ID, addresses, token: `${TOKEN}&a=example.com:47321` },
    { hostId: `${HOST_ID}&x=1`, addresses, token: TOKEN },
  ])
    assert.equal(buildJoinLink(bad), null, JSON.stringify(bad));
});

test('the builder and the desktop app agree on how long a token may be', () => {
  for (const [length, ok] of [[7, false], [8, true], [256, true], [257, false]] as const) {
    const token = 'a'.repeat(length);
    assert.equal(buildJoinLink({ hostId: HOST_ID, addresses: [ADDRESS], token }) !== null, ok, `built with ${length}`);
    assert.equal(reasonOf(link({ t: token })), ok ? 'accepted' : 'token', `read with ${length}`);
  }
});

test('the builder and the desktop app agree on which addresses are local', () => {
  const hosts = ['pc', 'PC_1', 'pc.local', 'a.b.local', 'local', 'localhost', 'x.localhost', 'example.com', 'pc.', '.pc', '-pc', 'pc-', 'a..local'];
  hosts.push('10.0.0.1', '10.255.255.255', '10.0.0.256', '010.0.0.1', '10.0.01.1', '10.1', '10.0.0.1.', '172.15.0.1', '172.16.0.1', '172.31.0.1');
  hosts.push('172.32.0.1', '192.168.0.1', '192.169.0.1', '127.0.0.1', '8.8.8.8', '100.64.0.1', '169.254.0.1', '0x0a000001', '0x', '123', 'pc.123');
  hosts.push('::1', '[::1]', 'a b', 'pc%20', `${'a'.repeat(63)}`, `${'a'.repeat(64)}`, `${'a.'.repeat(130)}local`);
  const values = hosts.flatMap((host) => [`${host}:47321`, host]);
  values.push('pc:0', 'pc:1023', 'pc:1024', 'pc:65535', 'pc:65536', 'pc:99999', 'pc:047321', 'pc:47321 ', 'pc:47321\n', 'u@pc:47321');
  for (const value of values) {
    const desktop = parseHostAddress(value);
    const expected = !!desktop && desktop.host !== '127.0.0.1';
    assert.equal(buildJoinLink({ hostId: HOST_ID, addresses: [value], token: TOKEN }) !== null, expected, JSON.stringify(value));
  }
});

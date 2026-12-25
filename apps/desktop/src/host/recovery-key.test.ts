import assert from 'node:assert/strict';
import test from 'node:test';
import { isLastGroup, makeRecoveryKey, parseRecoveryKey, recoveryKeyGroups } from './recovery-key';

const key = Buffer.from('404142434445464748494a4b4c4d4e4f50515253', 'hex');
const shown = recoveryKeyGroups(key).join('-');
const parsed = (text: string) => {
  const result = parseRecoveryKey(text);
  return result.ok ? result.key.toString('hex') : result.problem;
};

test('a recovery key is 160 random bits in nine groups of four Crockford characters', () => {
  const a = makeRecoveryKey();
  assert.equal(a.length, 20);
  assert.notDeepEqual(a, makeRecoveryKey());
  const groups = recoveryKeyGroups(a);
  assert.equal(groups.length, 9);
  for (const group of groups) assert.match(group, /^[0-9A-HJKMNP-TV-Z]{4}$/);
  // All zeros and all ones, whose base32 is known without working it out.
  assert.deepEqual(recoveryKeyGroups(Buffer.alloc(20)).slice(0, 8), Array(8).fill('0000'));
  assert.deepEqual(recoveryKeyGroups(Buffer.alloc(20, 0xff)).slice(0, 8), Array(8).fill('ZZZZ'));
  assert.throws(() => recoveryKeyGroups(Buffer.alloc(19)), RangeError);
});

test('what was shown is read back, however it was typed', () => {
  const hex = key.toString('hex');
  assert.equal(parsed(shown), hex);
  assert.equal(parsed(shown.toLowerCase()), hex);
  assert.equal(parsed(` ${shown.replaceAll('-', ' ')}\n`), hex);
  assert.equal(parsed(shown.replaceAll('-', '–')), hex);
  assert.equal(parsed(shown.replaceAll('0', 'o').replaceAll('1', 'l')), hex);
  assert.equal(parsed(shown.replaceAll('1', 'I')), hex);
});

test('a wrong character is reported with its place, and a wrong length', () => {
  for (const bad of ['U', '*', 'é', 'ſ', 'ı']) {
    const chars = shown.replaceAll('-', '').split('');
    chars[6] = bad;
    assert.deepEqual(parseRecoveryKey(chars.join('')), { ok: false, problem: 'bad_character', position: 7 }, bad);
  }
  assert.equal(parsed(''), 'wrong_length');
  assert.equal(parsed(shown.slice(0, -1)), 'wrong_length');
  assert.equal(parsed(`${shown}0`), 'wrong_length');
  assert.equal(parsed('0'.repeat(100_000)), 'wrong_length');
});

test('the check group catches a mistyped or swapped character', () => {
  const plain = shown.replaceAll('-', '');
  for (let i = 0; i < plain.length; i++) {
    const other = plain[i] === '7' ? '8' : '7';
    assert.equal(parsed(plain.slice(0, i) + other + plain.slice(i + 1)), 'wrong_check', `place ${i}`);
    if (i + 1 < plain.length && plain[i] !== plain[i + 1]) {
      assert.equal(parsed(plain.slice(0, i) + plain[i + 1] + plain[i] + plain.slice(i + 2)), 'wrong_check', `swap ${i}`);
    }
  }
});

test('the last group can be asked for on its own', () => {
  const last = recoveryKeyGroups(key)[8]!;
  assert.ok(isLastGroup(key, ` ${last.toLowerCase()} `));
  assert.equal(isLastGroup(key, recoveryKeyGroups(key)[0]!), false);
  assert.equal(isLastGroup(key, ''), false);
});

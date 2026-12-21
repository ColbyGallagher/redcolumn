import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jsLiteral } from './jsLiteral.ts';

test('a form value written into a script reads back the same and cannot close the script or break its line', () => {
  const value = 'a</script><b>\u2028c\u2029"\\';
  const literal = jsLiteral(value);
  assert.doesNotMatch(literal, /[<>/\u2028\u2029]/);
  assert.equal(JSON.parse(literal), value);
  // unsafe-ok: the test's point is that the literal reads back as JavaScript; it is built from a fixed string above
  assert.equal(new Function(`return ${literal};`)(), value);
  // Numbers and null are written as they are.
  assert.deepEqual([jsLiteral(2.5), jsLiteral(null)], ['2.5', 'null']);
});

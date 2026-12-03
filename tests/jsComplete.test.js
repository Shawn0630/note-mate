import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeJavaScript } from '../src/jsComplete.js';

const names = (r) => r.map((c) => c.name);

test('jsComplete: array methods from a literal', () => {
  const r = completeJavaScript('const arr = [1, 2, 3];\narr.', 2, 4);
  assert.ok(names(r).includes('map'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('filter'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('length'), JSON.stringify(names(r)));
  assert.ok(r.length <= 50);
});

test('jsComplete: object own properties', () => {
  const r = completeJavaScript("const user = { name: 'Ann', age: 30 };\nuser.", 2, 5);
  assert.ok(names(r).includes('name'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('age'), JSON.stringify(names(r)));
});

test('jsComplete: Math and console globals', () => {
  assert.ok(names(completeJavaScript('Math.', 1, 5)).includes('sqrt'));
  assert.ok(names(completeJavaScript('console.', 1, 8)).includes('log'));
});

test('jsComplete: string literal and string variable', () => {
  assert.ok(names(completeJavaScript('"hi".', 1, 5)).includes('charAt'));
  assert.ok(names(completeJavaScript('const s = "hi";\ns.', 2, 2)).includes('toUpperCase'));
});

test('jsComplete: chained member access resolves the real type', () => {
  const r = completeJavaScript("const user = { address: { city: 'X' } };\nuser.address.", 2, 13);
  assert.ok(names(r).includes('city'), JSON.stringify(names(r)));
});

test('jsComplete: bare prefix offers own names first', () => {
  const r = completeJavaScript('function greet(n) { return "hi"; }\ngr', 2, 2);
  assert.ok(names(r).includes('greet'), JSON.stringify(names(r)));
});

test('jsComplete: unknown receiver completes to nothing (no global dump)', () => {
  assert.deepEqual(completeJavaScript('nosuchname_xyz.', 1, 15), []);
});

test('jsComplete: bad input degrades to []', () => {
  assert.deepEqual(completeJavaScript('', 1, 0), []);
  assert.deepEqual(completeJavaScript('x.', 0, 0), []);
  assert.deepEqual(completeJavaScript('x.', 1, 99), []);
  assert.deepEqual(completeJavaScript('x.', 2, 0), []);
});

// Latency: the first call parses the lib files (one-time per process);
// warm calls must stay far under the ~0.5–1.2s the Jedi path costs.
// (Measured on this VM: cold ~0.7–0.9s, warm ~6–20ms.)
test('jsComplete: latency is interactive after the first call', () => {
  const snippet = 'const arr = [1, 2, 3];\narr.';
  const coldStart = performance.now();
  completeJavaScript(snippet, 2, 4);
  const coldMs = performance.now() - coldStart;
  assert.ok(coldMs < 5000, `cold call took ${coldMs.toFixed(0)}ms`);
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const r = completeJavaScript(snippet, 2, 4);
    const ms = performance.now() - start;
    assert.ok(names(r).includes('map'));
    assert.ok(ms < 1000, `warm call took ${ms.toFixed(0)}ms`);
  }
});

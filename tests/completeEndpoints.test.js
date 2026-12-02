import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-complete-'));
process.env.DATA_DIR = tmp;

const { default: app } = await import('../src/server.js');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

const post = async (body) => {
  const res = await fetch(`${base}/api/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

const names = (json) => (json.completions ?? []).map((c) => c.name);

test('POST /api/complete: 400 on bad language / missing / empty / oversize code', async () => {
  const cases = [
    [{ language: 'java', code: 'x.', line: 1, column: 2 }, /language must be python/],
    [{ language: 'python', line: 1, column: 0 }, /code must be a non-empty string/],
    [{ language: 'python', code: '   ', line: 1, column: 0 }, /code must be a non-empty string/],
    [{ language: 'python', code: 'x'.repeat(200 * 1024 + 1), line: 1, column: 1 }, /exceeds/],
  ];
  for (const [body, re] of cases) {
    const { status, json } = await post(body);
    assert.equal(status, 400, JSON.stringify(json));
    assert.match(json.error, re);
  }
});

test('POST /api/complete: 400 on out-of-range line / column', async () => {
  const code = 'import json\njson.';
  const cases = [
    [{ language: 'python', code, line: 0, column: 0 }, /line must be/],
    [{ language: 'python', code, line: 3, column: 0 }, /line must be/],
    [{ language: 'python', code, line: 1.5, column: 0 }, /line must be/],
    [{ language: 'python', code, line: 2, column: 6 }, /column must be/],
    [{ language: 'python', code, line: 2, column: -1 }, /column must be/],
    [{ language: 'python', code, line: '2', column: 5 }, /line must be/],
  ];
  for (const [body, re] of cases) {
    const { status, json } = await post(body);
    assert.equal(status, 400, JSON.stringify(json));
    assert.match(json.error, re);
  }
});

test('POST /api/complete: json. lists dumps and loads', async () => {
  const { status, json } = await post({ language: 'python', code: 'import json\njson.', line: 2, column: 5 });
  assert.equal(status, 200, JSON.stringify(json));
  assert.ok(names(json).includes('dumps'), JSON.stringify(names(json)));
  assert.ok(names(json).includes('loads'), JSON.stringify(names(json)));
  // Shape: name + type + description on every row.
  for (const c of json.completions) {
    assert.equal(typeof c.name, 'string');
    assert.equal(typeof c.type, 'string');
    assert.equal(typeof c.description, 'string');
  }
  assert.ok(json.completions.length <= 50);
  // No redundant description: a module's description must not restate
  // its type and name ('module codecs' → ''), a function's keeps its
  // signature word ('def dump').
  const byName = Object.fromEntries(json.completions.map((c) => [c.name, c]));
  assert.equal(byName.codecs.description, '');
  assert.equal(byName.dump.description, 'def dump');
});

test('POST /api/complete: prefix filters (json.du → dump, dumps)', async () => {
  const { status, json } = await post({ language: 'python', code: 'import json\njson.du', line: 2, column: 7 });
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(names(json), ['dump', 'dumps']);
});

test('POST /api/complete: instance inference from a class in the code', async () => {
  const code = [
    'class Widget:',
    '    def render(self): ...',
    '    def resize(self, w, h): ...',
    '    @property',
    '    def title(self): ...',
    '',
    'w = Widget()',
    'w.',
  ].join('\n');
  const { status, json } = await post({ language: 'python', code, line: 8, column: 2 });
  assert.equal(status, 200, JSON.stringify(json));
  assert.ok(names(json).includes('render'), JSON.stringify(names(json)));
  assert.ok(names(json).includes('resize'), JSON.stringify(names(json)));
  assert.ok(names(json).includes('title'), JSON.stringify(names(json)));
});

test('POST /api/complete: empty completions for an undefined name', async () => {
  const { status, json } = await post({ language: 'python', code: 'nosuchname_xyz.', line: 1, column: 14 });
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(json.completions, []);
});

test('POST /api/complete: bare-name completion offers names in scope', async () => {
  const { status, json } = await post({ language: 'python', code: 'import json\njs', line: 2, column: 2 });
  assert.equal(status, 200, JSON.stringify(json));
  assert.ok(names(json).includes('json'), JSON.stringify(names(json)));
});

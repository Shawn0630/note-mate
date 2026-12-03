import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-inline-suggest-'));
process.env.DATA_DIR = tmp;
// No real .env: the stub (or its absence) decides everything here.
process.env.LLM_ENV_FILE = path.join(tmp, 'no-such.env');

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
  const res = await fetch(`${base}/api/inline-suggest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

// Run fn with LLM_STUB_RESPONSE set to value (restored after).
const withStub = async (value, fn) => {
  const saved = process.env.LLM_STUB_RESPONSE;
  process.env.LLM_STUB_RESPONSE = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.LLM_STUB_RESPONSE;
    else process.env.LLM_STUB_RESPONSE = saved;
  }
};

test('POST /api/inline-suggest: 400 on bad language / missing / empty / oversize code', async () => {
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

test('POST /api/inline-suggest: 400 on out-of-range line / column', async () => {
  const code = 'import torch\nx = torch';
  const cases = [
    [{ language: 'python', code, line: 0, column: 0 }, /line must be/],
    [{ language: 'python', code, line: 3, column: 0 }, /line must be/],
    [{ language: 'python', code, line: 2, column: 10 }, /column must be/],
    [{ language: 'python', code, line: 2, column: -1 }, /column must be/],
  ];
  for (const [body, re] of cases) {
    const { status, json } = await post(body);
    assert.equal(status, 400, JSON.stringify(json));
    assert.match(json.error, re);
  }
});

test('POST /api/inline-suggest: stub echoing the whole line returns only the rest', async () => {
  await withStub('x = torch.zeros(3, 4)', async () => {
    const { status, json } = await post({ language: 'python', code: 'import torch\nx = torch', line: 2, column: 9 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, '.zeros(3, 4)');
  });
});

test('POST /api/inline-suggest: stub continuation is returned as-is', async () => {
  await withStub('foo()', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = ', line: 1, column: 4 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, 'foo()');
  });
});

test('POST /api/inline-suggest: only the first line, fences stripped', async () => {
  await withStub('foo()\nbar()', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = ', line: 1, column: 4 });
    assert.equal(json.suggestion, 'foo()');
  });
  await withStub('```python\nfoo()\n```', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = ', line: 1, column: 4 });
    assert.equal(json.suggestion, 'foo()');
  });
});

test('POST /api/inline-suggest: stub equal to the typed prefix suggests nothing', async () => {
  await withStub('x = torch', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, '');
  });
});

test('POST /api/inline-suggest: unconfigured LLM degrades to an empty suggestion', async () => {
  const saved = process.env.LLM_STUB_RESPONSE;
  delete process.env.LLM_STUB_RESPONSE;
  try {
    const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, '');
  } finally {
    if (saved !== undefined) process.env.LLM_STUB_RESPONSE = saved;
  }
});

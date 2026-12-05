// Endpoint tests for POST /api/projects/:slug/ai-compact — the escape
// hatch for the 2000-char client limit. The LLM is stubbed with
// LLM_STUB_RESPONSE (returned verbatim by generateText, no key needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readAiCalls } from '../src/aiCallLog.js';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-ai-compact-'));
process.env.DATA_DIR = tmp;
process.env.LLM_ENV_FILE = path.join(tmp, 'no-such.env');

const { default: app } = await import('../src/server.js');

let server;
let base;
const projectDir = path.join(tmp, 'projects', 'fixture-book');

async function withLlmEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  const savedFile = process.env.LLM_ENV_FILE;
  process.env.LLM_ENV_FILE = '/nonexistent/none.env';
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (savedFile === undefined) delete process.env.LLM_ENV_FILE; else process.env.LLM_ENV_FILE = savedFile;
  }
}

before(async () => {
  await fs.mkdir(path.join(projectDir, 'notes'), { recursive: true });
  await fs.writeFile(path.join(projectDir, 'project.json'), JSON.stringify({
    slug: 'fixture-book', title: 'Fixture Book', kind: 'pdf',
    sourceType: 'file', file: 'source.pdf', outline: [], chapterMap: {},
  }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

const post = async (slug, body) => {
  const res = await fetch(`${base}/api/projects/${slug}/ai-compact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

test('POST ai-compact: stub is returned verbatim as the compacted text', async () => {
  await withLlmEnv({ LLM_STUB_RESPONSE: 'Explain attention briefly.' }, async () => {
    const { status, json } = await post('fixture-book', { text: `Summarize this. ${'x'.repeat(2100)}` });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.text, 'Explain attention briefly.');
  });
});

test('POST ai-compact: a still-over-2000 stub is returned as-is (client re-shows the buttons)', async () => {
  const long = `Still long. ${'y'.repeat(2100)}`;
  await withLlmEnv({ LLM_STUB_RESPONSE: long }, async () => {
    const { status, json } = await post('fixture-book', { text: `Please compact this. ${'z'.repeat(2100)}` });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.text, long);
    assert.ok(json.text.length > 2000);
  });
});

test('POST ai-compact: 503 with the not-configured message when the LLM is off', async () => {
  await withLlmEnv({ LLM_STUB_RESPONSE: undefined, LLM_API_KEY: undefined, LLM_MODEL: undefined }, async () => {
    const { status, json } = await post('fixture-book', { text: 'Compact this please.' });
    assert.equal(status, 503);
    assert.equal(json.error, 'LLM not configured');
    assert.match(json.hint, /LLM_API_KEY/);
  });
});

test('POST ai-compact: 400s — empty text, non-string text, text over 20000 chars', async () => {
  const cases = [
    [{ text: '   ' }, /text.*required/],
    [{ text: 42 }, /text.*required/],
    [{}, /text.*required/],
    [{ text: 'x'.repeat(20001) }, /exceeds/],
  ];
  for (const [body, re] of cases) {
    const { status, json } = await post('fixture-book', body);
    assert.equal(status, 400, JSON.stringify(json));
    assert.match(json.error, re);
  }
});

test('POST ai-compact: 404 for an unknown project', async () => {
  await withLlmEnv({ LLM_STUB_RESPONSE: 'short' }, async () => {
    const { status, json } = await post('no-such-project', { text: 'Compact this.' });
    assert.equal(status, 404);
    assert.match(json.error, /project not found/);
  });
});

test('POST ai-compact: the call is logged as feature ai-compact', async () => {
  await withLlmEnv({ LLM_STUB_RESPONSE: 'Compacted request.' }, async () => {
    const { status } = await post('fixture-book', { text: 'A very long request to compact. '.repeat(100) });
    assert.equal(status, 200);
    const { calls } = readAiCalls({ limit: 5 }, tmp);
    assert.ok(calls.length >= 1);
    assert.equal(calls[0].feature, 'ai-compact');
    assert.equal(calls[0].status, 'ok');
    assert.match(calls[0].prompt, /under 1800 characters/);
    assert.equal(calls[0].rawResponse, 'Compacted request.');
  });
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTinyPdf } from './pdftext.test.js';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-ai-md-'));
process.env.DATA_DIR = tmp;
process.env.LLM_ENV_FILE = path.join(tmp, 'no-such.env');

const { default: app } = await import('../src/server.js');

let server;
let base;
const projectDir = path.join(tmp, 'projects', 'fixture-md');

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
  await fs.writeFile(path.join(projectDir, 'source.pdf'), makeTinyPdf('Fixture Book'));
  await fs.writeFile(path.join(projectDir, 'project.json'), JSON.stringify({
    slug: 'fixture-md',
    title: 'Fixture Book',
    kind: 'pdf',
    sourceType: 'file',
    file: 'source.pdf',
    outline: [{ title: 'Introduction', page: 1 }],
    chapterMap: {},
    materials: [],
  }));
  await fs.writeFile(path.join(projectDir, 'notes', 'notes.md'),
    '# Fixture Book\n\n## 1. Introduction\n\nMy intro notes.\n');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

const post = async (slug, path, body) => {
  const res = await fetch(`${base}/api/projects/${slug}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

const STUB_MD = '### What xenc is\n\n- A 5×27 tensor of one-hot encodings.';

// --- ai-markdown -----------------------------------------------------------

test('POST ai-markdown: stub returns markdown + chapter range + context', async () => {
  await withLlmEnv({ LLM_STUB_RESPONSE: STUB_MD }, async () => {
    const { status, json } = await post('fixture-md', '/ai-markdown', {
      chapter: 'Introduction',
      prompt: 'Explain what xenc is in 3 bullets.',
      notebook: 'notes/md-demo.ipynb',
      cells: ['--- cell 1 (code) ---\nxenc.shape\n[outputs]\ntorch.Size([5, 27])'],
    });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.markdown, STUB_MD);
    assert.deepEqual(json.chapter, { title: 'Introduction', startPage: 1, endPage: 1 });
    assert.equal(json.source, null);
    assert.ok(json.contextChars > 0);
  });
});

test('POST ai-markdown: 503 with the clear not-configured message when the LLM is off', async () => {
  await withLlmEnv({ LLM_STUB_RESPONSE: undefined, LLM_API_KEY: undefined, LLM_MODEL: undefined }, async () => {
    const { status, json } = await post('fixture-md', '/ai-markdown', {
      prompt: 'Write a note.', notebook: 'notes/md-demo.ipynb',
    });
    assert.equal(status, 503);
    assert.equal(json.error, 'LLM not configured');
    assert.match(json.hint, /LLM_API_KEY/);
  });
});

test('POST ai-markdown: 400s — empty/over-long prompt, bad notebook, bad page, bad cells/history', async () => {
  const cases = [
    [{ prompt: '   ', notebook: 'notes/md-demo.ipynb' }, /prompt.*required/],
    [{ prompt: 'x'.repeat(2001), notebook: 'notes/md-demo.ipynb' }, /exceeds/],
    [{ prompt: 'hi' }, /notebook/],
    [{ prompt: 'hi', notebook: 'notes.md' }, /notebook/],
    [{ prompt: 'hi', notebook: '../escape.ipynb' }, /inside the project/],
    [{ prompt: 'hi', notebook: 'notes/md-demo.ipynb', page: 0 }, /page must be a positive integer/],
    [{ prompt: 'hi', notebook: 'notes/md-demo.ipynb', cells: 'not an array' }, /cells must be an array/],
    [{ prompt: 'hi', notebook: 'notes/md-demo.ipynb', history: [{ role: 'bogus', content: 'x' }] }, /history entries/],
    [{ prompt: 'hi', notebook: 'notes/md-demo.ipynb', targetCell: -1 }, /targetCell must be a non-negative integer/],
  ];
  for (const [body, re] of cases) {
    const { status, json } = await post('fixture-md', '/ai-markdown', body);
    assert.equal(status, 400, JSON.stringify(json));
    assert.match(json.error, re);
  }
});

test('POST ai-markdown: whole-notebook cells + targetCell are accepted (32k budget)', async () => {
  await withLlmEnv({ LLM_STUB_RESPONSE: STUB_MD }, async () => {
    const cells = Array.from({ length: 21 }, (_, i) => (
      i === 0
        ? '--- cell 0 (markdown) · TARGET — replace this cell ---\n## Notes'
        : `--- cell ${i} (code) ---\n# cell ${i}\nx = ${i}`
    ));
    const { status, json } = await post('fixture-md', '/ai-markdown', {
      chapter: 'Introduction',
      prompt: 'Summarize this cell.',
      notebook: 'notes/md-demo.ipynb',
      cells,
      targetCell: 0,
    });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.markdown, STUB_MD);
  });
});

test('POST ai-markdown: notes.md is never written by the endpoint', async () => {
  const notesPath = path.join(projectDir, 'notes', 'notes.md');
  const before = await fs.readFile(notesPath, 'utf8');
  await withLlmEnv({ LLM_STUB_RESPONSE: STUB_MD }, async () => {
    const { status } = await post('fixture-md', '/ai-markdown', {
      chapter: 'Introduction',
      prompt: 'Explain what xenc is.',
      notebook: 'notes/md-demo.ipynb',
      cells: [],
    });
    assert.equal(status, 200);
  });
  assert.equal(await fs.readFile(notesPath, 'utf8'), before);
});

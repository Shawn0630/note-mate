// Unit tests for the Pyright LSP client (src/pyrightClient.js) against
// the mock language server (tests/fixtures/pyright-mock-server.mjs) —
// no real pyright process is spawned here. Real-pyright behaviour
// (including the unary-minus case) is covered by the endpoint tests
// (tests/adminSettings.test.js) and the pyright probe.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PyrightClient, mapCompletionItem, resolveLangserverPath,
  LSP_KIND_NAMES,
} from '../src/pyrightClient.js';

const mockPath = fileURLToPath(new URL('./fixtures/pyright-mock-server.mjs', import.meta.url));
const clients = [];
after(async () => {
  for (const c of clients) { try { await c.shutdown(); } catch { /* gone */ } }
});

const mockClient = (opts = {}) => {
  const c = new PyrightClient({
    langserverPath: mockPath,
    pythonPath: 'python3',
    timeoutMs: 3000,
    startTimeoutMs: 5000,
    ...opts,
  });
  clients.push(c);
  return c;
};

test('mapCompletionItem: kind names, detail as description, documentation fallback', () => {
  assert.deepEqual(mapCompletionItem({ label: 'backward', kind: 2, detail: 'def backward() -> None' }), {
    name: 'backward', type: 'method', description: 'def backward() -> None',
  });
  assert.deepEqual(mapCompletionItem({ label: 'torch', kind: 9 }), { name: 'torch', type: 'module', description: '' });
  assert.equal(mapCompletionItem({ label: 'x', kind: 6, documentation: 'A variable.\nSecond line.' }).description, 'A variable.');
  assert.equal(mapCompletionItem({ label: 'x', kind: 6, documentation: { value: 'Doc object.' } }).description, 'Doc object.');
  assert.equal(LSP_KIND_NAMES[7], 'class');
  assert.equal(LSP_KIND_NAMES[14], 'keyword');
});

test('resolveLangserverPath + client status version: the bundled pyright is installed', async () => {
  const p = resolveLangserverPath();
  assert.ok(p.endsWith('langserver.index.js'), p);
  await fs.access(p);
  const c = mockClient();
  assert.match(c.getStatus().version, /^\d+\.\d+\.\d+$/);
  assert.equal(c.getStatus().state, 'stopped');
});

test('complete: mock server answers, items are mapped and capped', async () => {
  const c = mockClient();
  const out = await c.complete('probs = T()\nloss.', 2, 5);
  assert.deepEqual(out.map((i) => i.name), ['backward', 'log', 'mean', 'torch']);
  assert.deepEqual(out.map((i) => i.type), ['method', 'method', 'method', 'module']);
  assert.equal(out[0].description, 'def backward() -> None');
  assert.equal(c.getStatus().state, 'running');
  assert.ok(c.getStatus().version);
});

test('complete: the client answers server→client requests (workDoneProgress/create)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-pyright-progress-'));
  const flagFile = path.join(dir, 'progress');
  const c = new PyrightClient({
    langserverPath: mockPath,
    pythonPath: 'python3',
    timeoutMs: 3000,
    startTimeoutMs: 5000,
    spawnImpl: (await import('node:child_process')).spawn,
  });
  clients.push(c);
  // The mock only sends the progress request when MOCK_PROGRESS_RESPONSE
  // is set — it is read at mock start, so pass it via env of the child.
  // Node's spawn inherits process.env; set it around start().
  process.env.MOCK_PROGRESS_RESPONSE = flagFile;
  try {
    await c.start();
    await new Promise((r) => setTimeout(r, 2600));
    assert.equal(await fs.readFile(flagFile, 'utf8'), 'yes');
  } finally {
    delete process.env.MOCK_PROGRESS_RESPONSE;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('complete: a server that never answers times out and the client restarts on the next request', async () => {
  const c = mockClient();
  // Start against the answering mock first so the server is up.
  await c.start();
  // Now point the same client at the never-answering mock: kill the
  // running server and restart with the env flag.
  await c.shutdown();
  process.env.MOCK_NEVER_COMPLETE = '1';
  try {
    await assert.rejects(c.complete('x.', 1, 2), /timed out/);
  } finally {
    delete process.env.MOCK_NEVER_COMPLETE;
  }
  assert.equal(c.getStatus().state, 'stopped');
  // Next request restarts against the (now answering) mock.
  const out = await c.complete('x.', 1, 2);
  assert.ok(out.length > 0);
  assert.equal(c.getStatus().state, 'running');
});

test('noteFallback counts Jedi fallbacks for the Admin status', () => {
  const c = mockClient();
  assert.equal(c.getStatus().fallbackCount, 0);
  c.noteFallback();
  c.noteFallback();
  assert.equal(c.getStatus().fallbackCount, 2);
});

test('complete: empty item list maps to []', async () => {
  const c = mockClient();
  process.env.MOCK_COMPLETION_ITEMS = '[]';
  try {
    await c.start();
    const out = await c.complete('x.', 1, 2);
    assert.deepEqual(out, []);
  } finally {
    delete process.env.MOCK_COMPLETION_ITEMS;
  }
});

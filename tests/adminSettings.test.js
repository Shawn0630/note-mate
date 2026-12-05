// Endpoint tests for the Admin settings + Python packages APIs and for
// the /api/complete engine routing (src/server.js). The Pyright tests
// use the REAL bundled pyright (no torch on this VM, so the
// unary-minus case uses a stub Tensor class defined in the snippet —
// real-torch completion is a Mac-side check). Package pip calls go
// through the fake pip (tests/fixtures/fake-pip) via NM_PYTHON_CMD, so
// no real pip is ever invoked here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-admin-settings-'));
process.env.DATA_DIR = tmp;

const { default: app } = await import('../src/server.js');
const { pyrightClient } = await import('../src/pyrightClient.js');

let server;
let base;
before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  try { await pyrightClient.shutdown(); } catch { /* gone */ }
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

const fakePip = fileURLToPath(new URL('./fixtures/fake-pip', import.meta.url));

async function req(p, opts = {}) {
  const res = await fetch(`${base}${p}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { res, json, text };
}
const get = (p) => req(p);
const postJson = (p, body) => req(p, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const names = (json) => (json.completions ?? []).map((c) => c.name);

async function setEngine(engine) {
  const r = await postJson('/api/admin/settings', { completionEngine: engine });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.completionEngine, engine);
}

async function waitJob(jobId, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    const r = await get(`/api/admin/packages/jobs/${jobId}`);
    assert.equal(r.res.status, 200, JSON.stringify(r.json));
    if (r.json.status === 'done' || r.json.status === 'failed') return r.json;
    assert.ok(Date.now() - t0 < timeoutMs, `job ${jobId} did not finish: ${JSON.stringify(r.json)}`);
    await new Promise((r2) => setTimeout(r2, 200));
  }
}

const readRecord = async () => {
  try { return JSON.parse(await fs.readFile(path.join(tmp, 'python-packages.json'), 'utf8')); }
  catch { return null; }
};

// ---- settings ----

test('admin settings: defaults, save, invalid engine is 400, unknown keys dropped', async () => {
  let r = await get('/api/admin/settings');
  assert.equal(r.res.status, 200);
  assert.deepEqual(r.json, { version: 1, completionEngine: 'jedi' });

  r = await postJson('/api/admin/settings', { completionEngine: 'pyright' });
  assert.equal(r.res.status, 200);
  assert.equal(r.json.completionEngine, 'pyright');
  r = await get('/api/admin/settings');
  assert.equal(r.json.completionEngine, 'pyright');

  r = await postJson('/api/admin/settings', { completionEngine: 'pylance' });
  assert.equal(r.res.status, 400);
  assert.match(r.json.error, /completionEngine must be/);

  r = await postJson('/api/admin/settings', { unknownKey: 'x' });
  assert.equal(r.res.status, 200);
  assert.equal(r.json.completionEngine, 'pyright');
  assert.equal(r.json.unknownKey, undefined);

  await setEngine('jedi');
});

test('admin pyright-status: reports the selected engine and server state', async () => {
  const r = await get('/api/admin/pyright-status');
  assert.equal(r.res.status, 200);
  assert.equal(r.json.engine, 'jedi');
  assert.equal(r.json.state, 'stopped');
  assert.match(r.json.version, /^\d+\.\d+\.\d+$/);
  assert.equal(r.json.fallbackCount, 0);
});

// ---- /api/complete engine routing (real pyright) ----

const MINUS_CODE = `class T:
    def log(self): return T()
    def mean(self): return T()
    def backward(self): pass
    def __neg__(self): return T()
    def __getitem__(self, k): return T()
probs = T()
loss = -probs[0].log().mean()
loss.`;

test('complete with engine=pyright: json. completes and the unary-minus case completes', async () => {
  await setEngine('pyright');
  let r = await postJson('/api/complete', { language: 'python', code: 'import json\njson.', line: 2, column: 5 });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.engine, 'pyright');
  assert.ok(names(r.json).includes('dumps'), JSON.stringify(names(r.json)));
  assert.ok(names(r.json).includes('loads'), JSON.stringify(names(r.json)));

  // The case Jedi cannot do: `loss` through a unary minus.
  r = await postJson('/api/complete', { language: 'python', code: MINUS_CODE, line: 9, column: 5 });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.engine, 'pyright');
  assert.ok(names(r.json).includes('backward'), JSON.stringify(names(r.json)));
  assert.ok(names(r.json).includes('log'), JSON.stringify(names(r.json)));
  assert.ok(names(r.json).includes('mean'), JSON.stringify(names(r.json)));
  const status = await get('/api/admin/pyright-status');
  assert.equal(status.json.state, 'running');
  assert.equal(status.json.fallbackCount, 0);
  await setEngine('jedi');
});

test('complete with engine=jedi: the same unary-minus case returns [] (Jedi gap)', async () => {
  const r = await postJson('/api/complete', { language: 'python', code: MINUS_CODE, line: 9, column: 5 });
  assert.equal(r.res.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.engine, 'jedi');
  assert.deepEqual(r.json.completions, []);
});

// ---- packages (fake pip via NM_PYTHON_CMD) ----

test('admin packages: list shows installed packages with the recorded flag', async () => {
  process.env.NM_PYTHON_CMD = fakePip;
  process.env.FAKE_PIP_PACKAGES = JSON.stringify([
    { name: 'cowsay', version: '6.1' },
    { name: 'requests', version: '2.32.0' },
  ]);
  try {
    const r = await get('/api/admin/packages');
    assert.equal(r.res.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.python, fakePip);
    assert.deepEqual(r.json.packages, [
      { name: 'cowsay', version: '6.1', recorded: false },
      { name: 'requests', version: '2.32.0', recorded: false },
    ]);
  } finally {
    delete process.env.FAKE_PIP_PACKAGES;
  }
});

test('admin packages: install records the package, remove unrecords it; bad input is 400', async () => {
  process.env.NM_PYTHON_CMD = fakePip;
  try {
    let r = await postJson('/api/admin/packages/install', { specifier: 'requests; rm -rf /' });
    assert.equal(r.res.status, 400);
    r = await postJson('/api/admin/packages/install', { specifier: 'https://example.com/x.tar.gz' });
    assert.equal(r.res.status, 400);
    r = await postJson('/api/admin/packages/install', { specifier: '' });
    assert.equal(r.res.status, 400);

    r = await postJson('/api/admin/packages/install', { specifier: 'cowsay==6.1' });
    assert.equal(r.res.status, 202, JSON.stringify(r.json));
    const installJob = await waitJob(r.json.jobId);
    assert.equal(installJob.status, 'done', JSON.stringify(installJob));
    assert.match(installJob.detail, /Recorded/);
    const recorded = await readRecord();
    assert.ok(recorded.packages.some((p) => p.package === 'cowsay==6.1' && p.importName === 'cowsay'),
      JSON.stringify(recorded));

    // The list now flags cowsay as recorded (fake pip still lists it).
    process.env.FAKE_PIP_PACKAGES = JSON.stringify([{ name: 'cowsay', version: '6.1' }]);
    r = await get('/api/admin/packages');
    assert.deepEqual(r.json.packages, [{ name: 'cowsay', version: '6.1', recorded: true }]);
    delete process.env.FAKE_PIP_PACKAGES;

    r = await postJson('/api/admin/packages/remove', { package: 'cowsay; echo hi' });
    assert.equal(r.res.status, 400);
    r = await postJson('/api/admin/packages/remove', { package: 'cowsay' });
    assert.equal(r.res.status, 202, JSON.stringify(r.json));
    const removeJob = await waitJob(r.json.jobId);
    assert.equal(removeJob.status, 'done', JSON.stringify(removeJob));
    const after = await readRecord();
    assert.ok(!after.packages.some((p) => p.package.includes('cowsay')), JSON.stringify(after));
  } finally {
    delete process.env.NM_PYTHON_CMD;
    delete process.env.FAKE_PIP_PACKAGES;
  }
});

test('admin packages: a failing install reports failed with the pip error', async () => {
  process.env.NM_PYTHON_CMD = fakePip;
  process.env.FAKE_PIP_FAIL = '1';
  try {
    const r = await postJson('/api/admin/packages/install', { specifier: 'cowsay' });
    assert.equal(r.res.status, 202);
    const job = await waitJob(r.json.jobId);
    assert.equal(job.status, 'failed', JSON.stringify(job));
    assert.match(job.error, /simulated failure/);
    // A failed install records nothing.
    const rec = await readRecord();
    assert.ok(!rec || !rec.packages.some((p) => p.package.includes('cowsay')), JSON.stringify(rec));
  } finally {
    delete process.env.NM_PYTHON_CMD;
    delete process.env.FAKE_PIP_FAIL;
  }
});

test('admin packages: unknown job is 404', async () => {
  const r = await get('/api/admin/packages/jobs/pkg-nope');
  assert.equal(r.res.status, 404);
});

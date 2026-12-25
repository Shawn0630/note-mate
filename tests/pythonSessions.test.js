// Persistent Python sessions (the Jupyter model): ad-hoc single-cell
// runs share state across requests, Run all above restarts first.
// Manager-level tests use a factory instance with a stub stager and
// (for the timeout test) a short timeout; HTTP tests go through
// /api/execute with the real server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-py-sessions-'));
process.env.DATA_DIR = tmp;

// Dynamic imports: static imports hoist above the env assignments,
// and server.js starts its real :9300 listener unless NODE_ENV is
// already 'test' when it evaluates.
const { createPythonSessionManager, pythonSessionKey } = await import('../src/pythonSessions.js');
const { default: app, pythonSessions } = await import('../src/server.js');

const stubStage = async (dir) => ({ cwd: dir });
const manager = createPythonSessionManager({
  stageNotebookRepoFiles: stubStage, timeoutMs: 30_000, idleMs: 60_000,
});
const fastTimeout = createPythonSessionManager({
  // 2s: long enough for a cold python start (~0.5s) but far below the
  // 10s sleep, so the timeout fires while the cell is genuinely running.
  stageNotebookRepoFiles: stubStage, timeoutMs: 2000, idleMs: 60_000,
});
const nb = (p) => ({ slug: 'sess-proj', path: p });

let server;
let base;
const post = async (body) => {
  const res = await fetch(`${base}/api/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  // Sessions hold live python processes: kill them or node --test
  // never drains (their handles keep the event loop alive).
  manager.closeAll();
  fastTimeout.closeAll();
  pythonSessions.closeAll();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

// The session proc must be gone from the map before the next run can
// create a fresh one (the 'exit' event is async after SIGKILL).
const waitForSessionGone = async (key, ms = 5000) => {
  const start = Date.now();
  while (pythonSessions.__sessions.has(key) || manager.__sessions.has(key)) {
    if (Date.now() - start > ms) throw new Error(`session ${key} did not die in time`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

// ---- Manager-level: the session itself ----

test('ad-hoc runs share state across separate calls', async () => {
  const r1 = await manager.runCell(nb('a.ipynb'), 'x = 5');
  assert.equal(r1.exitCode, 0, JSON.stringify(r1));
  const r2 = await manager.runCell(nb('a.ipynb'), 'x + 1');
  assert.equal(r2.exitCode, 0, JSON.stringify(r2));
  assert.equal(r2.stdout, '6\n'); // last-expression display, no Run All
});

test('an error cell does not kill the session', async () => {
  await manager.runCell(nb('err.ipynb'), 'z = 9');
  const bad = await manager.runCell(nb('err.ipynb'), '1/0');
  assert.equal(bad.exitCode, 1);
  assert.match(bad.stderr, /ZeroDivisionError/);
  const after = await manager.runCell(nb('err.ipynb'), 'z + 1');
  assert.equal(after.exitCode, 0, JSON.stringify(after));
  assert.equal(after.stdout, '10\n');
});

test('restart clears the namespace', async () => {
  await manager.runCell(nb('restart.ipynb'), 'w = 3');
  manager.restartSession(nb('restart.ipynb'));
  const r = await manager.runCell(nb('restart.ipynb'), 'w');
  assert.equal(r.exitCode, 1, JSON.stringify(r));
  assert.match(r.stderr, /NameError/);
  assert.equal(r.sessionRestarted, undefined); // explicit restart: no surprise flag
});

test('two notebooks never share state', async () => {
  await manager.runCell(nb('one.ipynb'), 'shared = 1');
  const r = await manager.runCell(nb('two.ipynb'), 'shared');
  assert.equal(r.exitCode, 1, JSON.stringify(r));
  assert.match(r.stderr, /NameError/);
});

test('a killed process auto-restarts on the next run and reports the loss', async () => {
  const key = pythonSessionKey('sess-proj', 'kill.ipynb');
  await manager.runCell(nb('kill.ipynb'), 'v = 7');
  const session = manager.__sessions.get(key);
  assert.ok(session, 'session exists');
  session.proc.kill('SIGKILL');
  await waitForSessionGone(key);
  const r = await manager.runCell(nb('kill.ipynb'), 'v');
  assert.equal(r.sessionRestarted, true, JSON.stringify(r));
  assert.equal(r.exitCode, 1, JSON.stringify(r));
  assert.match(r.stderr, /NameError/);
  // The loss is reported once: the next run is clean.
  const r2 = await manager.runCell(nb('kill.ipynb'), 'v = 8\nv');
  assert.equal(r2.sessionRestarted, undefined, JSON.stringify(r2));
  assert.equal(r2.stdout, '8\n');
});

test('a run past the timeout kills the session and reports the restart', async () => {
  const r = await fastTimeout.runCell(nb('slow.ipynb'), 'import time\ntime.sleep(10)');
  assert.equal(r.exitCode, 1, JSON.stringify(r));
  assert.equal(r.sessionRestarted, true, JSON.stringify(r));
  assert.match(r.stderr, /Timed out after 2s/);
  const r2 = await fastTimeout.runCell(nb('slow.ipynb'), '1 + 1');
  assert.equal(r2.exitCode, 0, JSON.stringify(r2));
  assert.equal(r2.stdout, '2\n');
  assert.equal(r2.sessionRestarted, undefined, JSON.stringify(r2));
});

// Wait until a run is actually executing in the session (pending),
// so an interrupt lands mid-cell rather than before it starts.
const waitForPending = async (mgr, key, ms = 5000) => {
  const start = Date.now();
  while (!(mgr.__sessions.get(key)?.pending.size > 0)) {
    if (Date.now() - start > ms) throw new Error(`no pending run in ${key}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

test('interrupt stops an infinite loop; session and variables survive', async () => {
  const key = pythonSessionKey('sess-proj', 'loop.ipynb');
  await manager.runCell(nb('loop.ipynb'), 'x = 41');
  const running = manager.runCell(nb('loop.ipynb'), 'while True:\n    pass');
  await waitForPending(manager, key);
  await new Promise((r) => setTimeout(r, 300)); // genuinely inside the loop
  const res = manager.interruptSession(nb('loop.ipynb'));
  assert.deepEqual(res, { interrupted: true, force: false, running: true });
  const r = await running;
  assert.equal(r.exitCode, 1, JSON.stringify(r));
  assert.match(r.stderr, /KeyboardInterrupt/);
  assert.equal(r.sessionRestarted, undefined, JSON.stringify(r));
  // No re-run of earlier cells needed: x is still there.
  const after = await manager.runCell(nb('loop.ipynb'), 'x + 1');
  assert.equal(after.exitCode, 0, JSON.stringify(after));
  assert.equal(after.stdout, '42\n');
});

test('interrupt with nothing running is a no-op', async () => {
  await manager.runCell(nb('idle.ipynb'), 'i = 1');
  const res = manager.interruptSession(nb('idle.ipynb'));
  assert.deepEqual(res, { interrupted: false, force: false, running: false });
  const missing = manager.interruptSession(nb('never-ran.ipynb'));
  assert.deepEqual(missing, { interrupted: false, force: false, running: false });
  // The idle session is unharmed.
  const r = await manager.runCell(nb('idle.ipynb'), 'i + 1');
  assert.equal(r.stdout, '2\n');
});

test('force interrupt kills a SIGINT-ignoring cell; variables are lost', async () => {
  const key = pythonSessionKey('sess-proj', 'stubborn.ipynb');
  await manager.runCell(nb('stubborn.ipynb'), 'y = 1');
  const code = 'import signal\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nwhile True:\n    pass';
  const running = manager.runCell(nb('stubborn.ipynb'), code);
  await waitForPending(manager, key);
  await new Promise((r) => setTimeout(r, 300));
  // Plain interrupt is ignored by the cell: still running afterwards.
  assert.equal(manager.interruptSession(nb('stubborn.ipynb')).interrupted, true);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(manager.__sessions.get(key)?.pending.size > 0, 'still running after SIGINT');
  const res = manager.interruptSession(nb('stubborn.ipynb'), { force: true });
  assert.deepEqual(res, { interrupted: true, force: true, running: true });
  const r = await running;
  assert.equal(r.exitCode, 1, JSON.stringify(r));
  assert.equal(r.sessionRestarted, true, JSON.stringify(r));
  assert.match(r.stderr, /variables were lost/);
  // The next run reports the loss too, and y is gone.
  const after = await manager.runCell(nb('stubborn.ipynb'), 'y');
  assert.equal(after.sessionRestarted, true, JSON.stringify(after));
  assert.equal(after.exitCode, 1, JSON.stringify(after));
  assert.match(after.stderr, /NameError/);
  // Reported once: the run after that is clean.
  const clean = await manager.runCell(nb('stubborn.ipynb'), 'y = 2\ny');
  assert.equal(clean.sessionRestarted, undefined, JSON.stringify(clean));
  assert.equal(clean.stdout, '2\n');
});

test('last-expression display: a _repr_png_ value renders as an image', async () => {
  const png1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const code = [
    'import base64',
    'class P:',
    '    def _repr_png_(self):',
    `        return base64.b64decode('${png1}')`,
    'P()',
  ].join('\n');
  const r = await manager.runCell(nb('png.ipynb'), code);
  assert.equal(r.exitCode, 0, JSON.stringify(r));
  assert.equal(r.images.length, 1, JSON.stringify(r));
  assert.equal(r.images[0].mime, 'image/png');
  assert.equal(r.images[0].data, png1);
});

test('matplotlib plt.show() still produces an image in the session', async () => {
  const code = [
    'import matplotlib',
    "matplotlib.use('Agg')",
    'import matplotlib.pyplot as plt',
    'plt.plot([1, 2], [3, 4])',
    'plt.show()',
  ].join('\n');
  const r = await manager.runCell(nb('mpl.ipynb'), code);
  assert.equal(r.exitCode, 0, JSON.stringify(r));
  assert.equal(r.images.length, 1, JSON.stringify(r));
  assert.equal(r.images[0].mime, 'image/png');
  assert.ok(r.images[0].data.startsWith('iVBOR'));
});

const hasDot = (() => {
  try {
    execSync('which dot', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('last-expression display: a graphviz Digraph renders as an image', { skip: !hasDot }, async () => {
  const code = [
    'from graphviz import Digraph',
    'd = Digraph()',
    'd.edge("a", "b")',
    'd',
  ].join('\n');
  const r = await manager.runCell(nb('gv.ipynb'), code);
  assert.equal(r.exitCode, 0, JSON.stringify(r));
  assert.equal(r.images.length, 1, JSON.stringify(r));
  assert.equal(r.images[0].mime, 'image/png');
  assert.ok(r.images[0].data.startsWith('iVBOR'));
});

// ---- HTTP-level: /api/execute through the sessions ----

test('HTTP: two single-cell Runs share state, no Run All', async () => {
  const p = 'http-a.ipynb';
  const r1 = await post({ language: 'python', code: 'x = 5', notebook: { slug: 'sess-proj', path: p } });
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r1.json.exitCode, 0, JSON.stringify(r1.json));
  const r2 = await post({ language: 'python', code: 'x + 1', notebook: { slug: 'sess-proj', path: p } });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.equal(r2.json.stdout, '6\n');
});

test('HTTP: Run all keeps state for later ad-hoc Runs', async () => {
  const p = 'http-runall.ipynb';
  const all = await post({
    language: 'python',
    cells: [{ source: 'a = 10' }, { source: 'a * 2' }],
    notebook: { slug: 'sess-proj', path: p },
  });
  assert.equal(all.status, 200, JSON.stringify(all.json));
  assert.equal(all.json.results[1].stdout, '20\n');
  const later = await post({ language: 'python', code: 'a + 1', notebook: { slug: 'sess-proj', path: p } });
  assert.equal(later.json.stdout, '11\n');
});

test('HTTP: Run all above restarts first — stale state is gone', async () => {
  const p = 'http-above.ipynb';
  // Define y ad-hoc, then Run all above with only the first cell:
  // the fresh session re-runs cell 0, and y is gone afterwards.
  await post({ language: 'python', code: 'y = 99', notebook: { slug: 'sess-proj', path: p } });
  const above = await post({
    language: 'python',
    cells: [{ source: 'x = 1' }],
    restart: true,
    notebook: { slug: 'sess-proj', path: p },
  });
  assert.equal(above.status, 200, JSON.stringify(above.json));
  assert.equal(above.json.results[0].exitCode, 0, JSON.stringify(above.json));
  assert.equal(above.json.sessionRestarted, undefined, JSON.stringify(above.json));
  const gone = await post({ language: 'python', code: 'y', notebook: { slug: 'sess-proj', path: p } });
  assert.equal(gone.json.exitCode, 1, JSON.stringify(gone.json));
  assert.match(gone.json.stderr, /NameError/);
  // ...while the re-run cell's own state survived the restart.
  const kept = await post({ language: 'python', code: 'x + 1', notebook: { slug: 'sess-proj', path: p } });
  assert.equal(kept.json.stdout, '2\n');
});

test('HTTP: single-cell {restart: true} restarts first (per-cell sequences)', async () => {
  const p = 'http-single-restart.ipynb';
  const notebook = { slug: 'sess-proj', path: p };
  await post({ language: 'python', code: 's = 5', notebook });
  const r = await post({ language: 'python', code: 's', notebook, restart: true });
  assert.equal(r.json.exitCode, 1, JSON.stringify(r.json));
  assert.match(r.json.stderr, /NameError/);
  assert.equal(r.json.sessionRestarted, undefined, JSON.stringify(r.json));
});

test('HTTP: run-all stop-on-error still marks later cells skipped', async () => {
  const p = 'http-stop.ipynb';
  const { json } = await post({
    language: 'python',
    cells: [{ source: 'q = 1' }, { source: '1/0' }, { source: 'q + 1' }],
    notebook: { slug: 'sess-proj', path: p },
  });
  assert.equal(json.results[0].exitCode, 0, JSON.stringify(json));
  assert.equal(json.results[1].exitCode, 1, JSON.stringify(json));
  assert.equal(json.results[2].skipped, true, JSON.stringify(json));
  assert.equal(json.results[2].exitCode, null, JSON.stringify(json));
});

test('HTTP: a killed session reports the loss on the next run', async () => {
  const p = 'http-kill.ipynb';
  const key = pythonSessionKey('sess-proj', p);
  await post({ language: 'python', code: 'k = 4', notebook: { slug: 'sess-proj', path: p } });
  const session = pythonSessions.__sessions.get(key);
  assert.ok(session, 'session exists');
  session.proc.kill('SIGKILL');
  await waitForSessionGone(key);
  const { json } = await post({ language: 'python', code: 'k', notebook: { slug: 'sess-proj', path: p } });
  assert.equal(json.sessionRestarted, true, JSON.stringify(json));
  assert.match(json.stderr, /NameError/);
});

test('HTTP: interrupt stops a running cell; variables survive', async () => {
  const p = 'http-loop.ipynb';
  const notebook = { slug: 'sess-proj', path: p };
  await post({ language: 'python', code: 'x = 41', notebook });
  const running = post({ language: 'python', code: 'while True:\n    pass', notebook });
  await waitForPending(pythonSessions, pythonSessionKey('sess-proj', p));
  await new Promise((r) => setTimeout(r, 300));
  const res = await fetch(`${base}/api/execute/interrupt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notebook }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { interrupted: true, force: false, running: true });
  const { json } = await running;
  assert.equal(json.exitCode, 1, JSON.stringify(json));
  assert.match(json.stderr, /KeyboardInterrupt/);
  assert.equal(json.sessionRestarted, undefined, JSON.stringify(json));
  const after = await post({ language: 'python', code: 'x + 1', notebook });
  assert.equal(after.json.stdout, '42\n');
  // Interrupt with nothing running: 200 no-op. Missing notebook: 400.
  const idle = await fetch(`${base}/api/execute/interrupt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notebook }),
  });
  assert.deepEqual(await idle.json(), { interrupted: false, force: false, running: false });
  const bad = await fetch(`${base}/api/execute/interrupt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(bad.status, 400);
});

test('HTTP: no notebook, single cell still runs one-shot (with display)', async () => {
  const { status, json } = await post({ language: 'python', code: '40 + 2' });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.exitCode, 0, JSON.stringify(json));
  assert.equal(json.stdout, '42\n');
});

test('HTTP: JavaScript cells mode is unaffected', async () => {
  // jsRunner has no last-expression display (pre-existing): the shared
  // scope is proven by console.log in the second cell.
  const { status, json } = await post({
    language: 'javascript',
    cells: [{ source: 'let j = 3;' }, { source: 'console.log(j + 4)' }],
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.results[1].stdout, '7\n');
});

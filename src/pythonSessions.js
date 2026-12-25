// Persistent per-notebook Python sessions — the Jupyter model.
//
// One long-lived `python3 src/pythonSession.py` child process per
// notebook (keyed by project slug + notebook path), speaking JSON
// lines over stdio. Every cell run in a notebook shares the one
// namespace, so an ad-hoc single-cell Run sees the variables earlier
// cells defined — no Run All required to get context.
//
// Lifecycle:
// - Created lazily on the first execute for that notebook. The
//   session's working directory is a fresh temp dir with the
//   notebook's repo files staged into it (the same staging the
//   one-shot runs used), so relative file reads resolve as before.
// - Runs are serialized per session: a second Run while one is
//   executing queues behind it — two execs never interleave in one
//   namespace.
// - Per-cell timeout (default 10 minutes, the same EXEC_TIMEOUT_MS
//   the one-shot runs used): the process is SIGKILLed, the session is
//   dropped, and the run reports `sessionRestarted: true` so the
//   client can say state was lost.
// - Process death (crash, OOM, a cell that kills the interpreter):
//   the next execute starts a fresh session and reports
//   `sessionRestarted: true` — except when the death was already
//   reported to the run it interrupted, which reports it once.
// - Idle expiry: a session idle for PYTHON_SESSION_IDLE_MS (30
//   minutes) is killed and its temp dir removed; the next execute
//   starts fresh and reports the loss the same way.
// - Explicit restart (Run all above) destroys the session without
//   the loss flag — the user asked for it.
// - Interrupt (the toolbar Stop button): SIGINT to the session
//   process, so the running cell raises KeyboardInterrupt and the
//   session + variables survive (the Jupyter model). Force stop
//   SIGKILLs and drops the session for code that ignores SIGINT;
//   the interrupted run and the next run both report the loss.
// - Sessions are in-memory only: a server restart drops them all.
//   A session process whose stdin closes (the server went away)
//   exits on its own, so a dead server leaves no orphans — unless a
//   cell is stuck in a native loop when the server dies, in which
//   case `pkill -f pythonSession.py` cleans up.
//
// The manager is a factory: the repo-file stager is injected (it
// lives in server.js, next to the project helpers) so this module
// has no import cycle with the server. `timeoutMs`/`idleMs` are
// overridable for tests.

import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PYTHON_SESSION_IDLE_MS = 30 * 60 * 1000; // 30 minutes
export const PYTHON_SESSION_TIMEOUT_MS = 600_000; // 10 minutes, per cell
const PYTHON_SESSION_MAX_LINE_BYTES = 32 * 1024 * 1024; // one reply line
const SESSION_SCRIPT = fileURLToPath(new URL('./pythonSession.py', import.meta.url));

export function pythonSessionKey(slug, notebookPath) {
  return `${slug}\0${notebookPath}`;
}

const diedResult = () => ({
  stdout: '',
  stderr: 'Python session died unexpectedly — session restarted, variables were lost\n',
  exitCode: 1,
  images: [],
  sessionRestarted: true,
});

function normalizeResult(msg) {
  return {
    stdout: typeof msg.stdout === 'string' ? msg.stdout : '',
    stderr: typeof msg.stderr === 'string' ? msg.stderr : '',
    exitCode: typeof msg.exitCode === 'number' ? msg.exitCode : 1,
    images: Array.isArray(msg.images) ? msg.images : [],
  };
}

export function createPythonSessionManager({
  stageNotebookRepoFiles,
  timeoutMs = PYTHON_SESSION_TIMEOUT_MS,
  idleMs = PYTHON_SESSION_IDLE_MS,
  pythonBin = 'python3',
} = {}) {
  const sessions = new Map(); // key -> session (live only)
  const lostKeys = new Set(); // keys whose session died unexpectedly
  const chains = new Map(); // key -> promise chain (run serialization)

  function touchIdle(session) {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (sessions.get(session.key) !== session) return;
      try { session.proc.kill('SIGTERM'); } catch { /* already gone */ }
      removeSession(session, { expected: false, reported: false });
      setTimeout(() => { try { session.proc.kill('SIGKILL'); } catch { /* gone */ } }, 2000).unref();
    }, idleMs);
    if (session.idleTimer.unref) session.idleTimer.unref();
  }

  // Drop a session from the map and clean up. `expected` is true only
  // for an explicit restart (the user asked for it); `reported` is
  // true when the loss was already told to the run it interrupted.
  // Any other removal records the key, so the next run on a fresh
  // session reports the loss once.
  function removeSession(session, { expected, reported }) {
    if (sessions.get(session.key) !== session) return;
    sessions.delete(session.key);
    if (!expected && !reported) lostKeys.add(session.key);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    for (const [, pending] of session.pending) {
      clearTimeout(pending.timer);
      pending.resolve(diedResult());
    }
    session.pending.clear();
    fsp.rm(session.dir, { recursive: true, force: true }).catch(() => {});
  }

  function destroySession(session, { expected }) {
    if (session.destroyed) return;
    session.destroyed = true;
    clearTimeout(session.idleTimer);
    try { session.proc.stdin.end(); } catch { /* already closed */ }
    try { session.proc.kill('SIGTERM'); } catch { /* already gone */ }
    setTimeout(() => { try { session.proc.kill('SIGKILL'); } catch { /* gone */ } }, 2000).unref();
    removeSession(session, { expected, reported: false });
  }

  function onStdout(session, chunk) {
    session.stdoutBuf += chunk.toString('utf8');
    if (session.stdoutBuf.length > PYTHON_SESSION_MAX_LINE_BYTES) {
      // Pathological output (a cell printing megabytes on one line):
      // kill the session and fail the pending run rather than grow
      // the buffer without bound.
      const pending = [...session.pending.values()];
      session.pending.clear();
      try { session.proc.kill('SIGKILL'); } catch { /* gone */ }
      removeSession(session, { expected: false, reported: true });
      for (const p of pending) {
        clearTimeout(p.timer);
        p.resolve({
          stdout: '',
          stderr: 'Session output exceeded the size limit — session restarted, variables were lost\n',
          exitCode: 1,
          images: [],
          sessionRestarted: true,
        });
      }
      return;
    }
    let idx;
    while ((idx = session.stdoutBuf.indexOf('\n')) !== -1) {
      const line = session.stdoutBuf.slice(0, idx);
      session.stdoutBuf = session.stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        // Stray bytes on the process stdout (user code writing to fd 1
        // directly, bypassing the redirect): ignore, the next line is
        // still a reply. Reply lines are always valid JSON.
        continue;
      }
      const pending = session.pending.get(msg.id);
      if (!pending) continue;
      session.pending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.resolve(normalizeResult(msg));
    }
  }

  function onProcExit(session) {
    if (sessions.get(session.key) !== session) return; // already removed
    session.dead = true;
    const hadPending = session.pending.size > 0;
    removeSession(session, { expected: false, reported: hadPending });
  }

  async function createSession(key, notebook) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'note-mate-session-'));
    let cwd = dir;
    try {
      const staged = await stageNotebookRepoFiles(dir, notebook);
      if (staged && typeof staged.cwd === 'string') cwd = staged.cwd;
    } catch {
      // Staging never blocks the session: a staging failure just runs
      // without the files, as the one-shot path did.
    }
    const proc = spawn(pythonBin, [SESSION_SCRIPT], {
      cwd,
      env: { ...process.env, MPLBACKEND: 'Agg' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const session = {
      key, slug: notebook.slug, path: notebook.path,
      dir, cwd, proc,
      nextId: 0,
      pending: new Map(),
      stdoutBuf: '',
      idleTimer: null,
      destroyed: false,
      dead: false,
      reportLoss: false,
    };
    sessions.set(key, session);
    // A previous session died unexpectedly: the next run reports it.
    session.reportLoss = lostKeys.delete(key);
    proc.stdout.on('data', (chunk) => onStdout(session, chunk));
    proc.stderr.on('data', (chunk) => {
      session.lastStderr = String(chunk).slice(-500);
    });
    proc.on('error', () => onProcExit(session)); // spawn failure
    proc.on('exit', () => onProcExit(session));
    touchIdle(session);
    return session;
  }

  async function getOrCreateSession(key, notebook) {
    const existing = sessions.get(key);
    if (existing && !existing.dead && !existing.destroyed) return existing;
    if (existing) sessions.delete(key);
    return createSession(key, notebook);
  }

  // One cell in the session. Resolves with a result dict (never
  // rejects for user-code failures); rejects only when the session
  // itself cannot be created (spawn/mkdtemp failure).
  function executeInSession(session, code) {
    return new Promise((resolve) => {
      if (session.dead || session.destroyed || session.proc.exitCode !== null) {
        resolve(diedResult());
        return;
      }
      const id = ++session.nextId;
      const timer = setTimeout(() => {
        session.pending.delete(id);
        try { session.proc.kill('SIGKILL'); } catch { /* already gone */ }
        removeSession(session, { expected: false, reported: true });
        resolve({
          stdout: '',
          stderr: `Timed out after ${timeoutMs / 1000}s — session restarted, variables were lost\n`,
          exitCode: 1,
          images: [],
          sessionRestarted: true,
        });
      }, timeoutMs);
      session.pending.set(id, { resolve, timer });
      try {
        session.proc.stdin.write(`${JSON.stringify({ id, code })}\n`);
      } catch {
        session.pending.delete(id);
        clearTimeout(timer);
        removeSession(session, { expected: false, reported: true });
        resolve(diedResult());
      }
    });
  }

  async function runOnce(key, notebook, code) {
    const session = await getOrCreateSession(key, notebook);
    touchIdle(session);
    const result = await executeInSession(session, code);
    // A previous session died unexpectedly and this is the first run
    // on the fresh one: say so once, unless this run already did.
    if (session.reportLoss && !result.sessionRestarted) {
      result.sessionRestarted = true;
    }
    session.reportLoss = false;
    return result;
  }

  // Run one cell in the notebook's session, serialized behind any
  // run already in flight for the same notebook.
  function runCell(notebook, code) {
    const key = pythonSessionKey(notebook.slug, notebook.path);
    const prev = chains.get(key) || Promise.resolve();
    const task = prev.then(() => runOnce(key, notebook, code));
    chains.set(key, task.then(() => undefined, () => undefined));
    return task;
  }

  // Explicit restart (Run all above): drop the session without the
  // loss flag — the user asked for it. The next run creates a fresh
  // session lazily.
  function restartSession(notebook) {
    const key = pythonSessionKey(notebook.slug, notebook.path);
    lostKeys.delete(key);
    const session = sessions.get(key);
    if (session) destroySession(session, { expected: true });
    return { restarted: true, hadSession: !!session };
  }

  // Stop the cell running in this notebook's session. Default is the
  // Jupyter interrupt: SIGINT, so the cell raises KeyboardInterrupt
  // (cellExec catches BaseException and reports it like any error)
  // and the session + variables survive. SIGINT is only sent while a
  // run is actually pending — an idle session has nothing to stop.
  // With {force: true} the session is SIGKILLed and dropped, for
  // code that ignores SIGINT (custom handler, stuck native call):
  // the interrupted run resolves with the died result and the key is
  // recorded as lost, so the next run on the fresh session also
  // reports sessionRestarted. Queued runs behind the interrupted one
  // proceed on the fresh session (the client stops its sequence on
  // the error result, so in practice there are none).
  function interruptSession(notebook, { force = false } = {}) {
    const key = pythonSessionKey(notebook.slug, notebook.path);
    const session = sessions.get(key);
    if (!session || session.dead || session.destroyed) {
      return { interrupted: false, force, running: false };
    }
    const running = session.pending.size > 0;
    if (force) {
      session.destroyed = true;
      try { session.proc.kill('SIGKILL'); } catch { /* already gone */ }
      removeSession(session, { expected: false, reported: false });
      return { interrupted: true, force: true, running };
    }
    if (!running) return { interrupted: false, force: false, running: false };
    try {
      session.proc.kill('SIGINT');
    } catch {
      return { interrupted: false, force: false, running };
    }
    return { interrupted: true, force: false, running: true };
  }

  // Kill every session (tests, server shutdown).
  function closeAll() {
    for (const session of [...sessions.values()]) {
      try { session.proc.kill('SIGKILL'); } catch { /* already gone */ }
      removeSession(session, { expected: true, reported: false });
    }
    chains.clear();
    lostKeys.clear();
  }

  return {
    runCell,
    restartSession,
    interruptSession,
    closeAll,
    // Test-only: the live sessions, keyed by pythonSessionKey().
    __sessions: sessions,
  };
}

// Pyright language-server client (LSP over stdio) for Python code
// completion — the type-aware alternative to Jedi (completeRunner.py).
//
// Why a second engine: Jedi is static analysis that never executes
// code, but it cannot infer a type through a unary minus
// (`loss = -probs[...].log().mean()` → `loss.` completes to []), so the
// popup stays empty. Pyright (Microsoft's open-source Python language
// server, the engine behind Pylance) does full type inference and
// completes that case. Pylance itself is VS Code-only and cannot be
// used here.
//
// Architecture: one persistent `pyright-langserver --stdio` process,
// started lazily on the first Pyright request and restarted on crash.
// Each completion assembles the same context the Jedi path receives
// (current cell + nearby cells) into one temp `.py` file in a workspace
// dir; the file is opened once and re-synced with didChange, then
// `textDocument/completion` is requested at the caret. LSP completion
// items are mapped back to the existing {name, type, description}
// contract, so the client popup needs no changes. The server never
// executes user code — pyright only analyses the temp file.
//
// Test hooks: `{spawnImpl, langserverPath, pythonPath, timeoutMs}`
// are injectable, so unit tests can run a mock LSP server
// (tests/fixtures/pyright-mock-server.mjs). Unit-tested in
// tests/pyrightClient.test.js.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

/** One completion request gets 10s (first start + analysis included
    in the start budget below). */
export const PYRIGHT_REQUEST_TIMEOUT_MS = 10000;
/** Starting the server (first request only) gets 15s. */
export const PYRIGHT_START_TIMEOUT_MS = 15000;
/** Same cap as the Jedi path (completeRunner.py). */
export const PYRIGHT_MAX_COMPLETIONS = 50;

/** LSP CompletionItemKind → the type string the popup renders. */
export const LSP_KIND_NAMES = {
  1: 'text', 2: 'method', 3: 'function', 4: 'constructor', 5: 'field',
  6: 'variable', 7: 'class', 8: 'interface', 9: 'module', 10: 'property',
  11: 'unit', 12: 'value', 13: 'enum', 14: 'keyword', 15: 'snippet',
  16: 'color', 17: 'file', 18: 'reference', 19: 'folder',
  20: 'enum member', 21: 'constant', 22: 'struct', 23: 'event',
  24: 'operator', 25: 'type parameter',
};

/** The analysis settings sent both as initializationOptions and via
    didChangeConfiguration. `diagnosticMode: openFilesOnly` keeps the
    server from scanning the whole workspace; `useLibraryCodeForTypes`
    lets it infer from library code (e.g. torch) when no stubs exist. */
export const PYRIGHT_ANALYSIS_SETTINGS = Object.freeze({
  typeCheckingMode: 'basic',
  autoSearchPaths: true,
  useLibraryCodeForTypes: true,
  diagnosticMode: 'openFilesOnly',
});

/** Resolve the bundled language-server entry point. The pyright npm
    package ships `langserver.index.js` next to its main entry. */
export function resolveLangserverPath() {
  const require = createRequire(import.meta.url);
  return path.join(path.dirname(require.resolve('pyright')), 'langserver.index.js');
}

/** Read the bundled pyright version synchronously (package.json, not
    the initialize result — pyright's initialize response carries no
    serverInfo). */
function pyrightVersionSync() {
  try {
    return createRequire(import.meta.url)('pyright/package.json').version || null;
  } catch {
    return null;
  }
}

/** Map one LSP completion item to the {name, type, description}
    contract the popup renders. `detail` is the signature line
    ("def log(self) -> Tensor"); `documentation` may be a string or a
    {value} MarkupContent object. */
export function mapCompletionItem(item) {
  const name = typeof item?.label === 'string' ? item.label
    : String(item?.label?.label ?? '');
  const type = LSP_KIND_NAMES[item?.kind] || 'value';
  let description = '';
  if (typeof item?.detail === 'string' && item.detail) description = item.detail;
  const doc = item?.documentation;
  const docText = typeof doc === 'string' ? doc
    : (doc && typeof doc.value === 'string' ? doc.value : '');
  if (docText && !description) description = docText.split('\n')[0];
  return { name, type, description: String(description || '').slice(0, 200) };
}

export class PyrightClient {
  constructor(opts = {}) {
    this.spawnImpl = opts.spawnImpl || spawn;
    this.langserverPath = opts.langserverPath || null;
    this.pythonPath = opts.pythonPath || process.env.NM_PYTHON_CMD || 'python3';
    this.timeoutMs = opts.timeoutMs ?? PYRIGHT_REQUEST_TIMEOUT_MS;
    this.startTimeoutMs = opts.startTimeoutMs ?? PYRIGHT_START_TIMEOUT_MS;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.startPromise = null;
    this.queue = Promise.resolve();
    this.workspaceDir = null;
    this.docUri = null;
    this.docOpened = false;
    this.docVersion = 0;
    this.status = {
      state: 'stopped', // 'stopped' | 'starting' | 'running' | 'failed'
      version: pyrightVersionSync(),
      lastError: null,
      restarts: 0,
      fallbackCount: 0,
    };
  }

  /** Current status for the Admin page. */
  getStatus() {
    return { ...this.status };
  }

  /** Count one Jedi fallback (called by the /api/complete route when
      Pyright fails and Jedi serves the request instead). */
  noteFallback() {
    this.status.fallbackCount += 1;
  }

  // ---- process management ----

  /** Start the server (idempotent; concurrent callers share one
      start). Rejects on spawn failure or an initialize timeout. */
  async start() {
    if (this.proc) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._startInner().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async _startInner() {
    this.status.state = 'starting';
    this.status.lastError = null;
    let langserverPath = this.langserverPath;
    try {
      langserverPath = langserverPath || resolveLangserverPath();
    } catch (err) {
      this.status.state = 'failed';
      this.status.lastError = `pyright not installed: ${err.message}`;
      throw new Error(this.status.lastError);
    }
    if (!this.workspaceDir) {
      this.workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'note-mate-pyright-'));
      this.docUri = pathToFileURL(path.join(this.workspaceDir, 'snippet.py')).href;
      this.docOpened = false;
      this.docVersion = 0;
    }
    const proc = this.spawnImpl(process.execPath, [langserverPath, '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    proc.stdout.on('data', (d) => this._onData(d));
    proc.stderr.on('data', () => { /* pyright logs to stderr; ignore */ });
    const onExit = () => {
      if (this.proc === proc) {
        this.proc = null;
        this.docOpened = false;
        this.status.state = 'stopped';
        for (const [id, { reject }] of this.pending) {
          this.pending.delete(id);
          reject(new Error('pyright server exited'));
        }
      }
    };
    proc.once('exit', onExit);
    proc.once('error', (err) => {
      this.status.state = 'failed';
      this.status.lastError = String((err && err.message) || err);
      onExit();
    });
    try {
      await this._request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(this.workspaceDir).href,
        capabilities: {},
        initializationOptions: {
          python: { pythonPath: this.pythonPath, analysis: { ...PYRIGHT_ANALYSIS_SETTINGS } },
        },
      }, this.startTimeoutMs);
      this._notify('initialized', {});
      this._notify('workspace/didChangeConfiguration', {
        settings: { python: { pythonPath: this.pythonPath, analysis: { ...PYRIGHT_ANALYSIS_SETTINGS } } },
      });
      this.status.state = 'running';
    } catch (err) {
      this.status.state = 'failed';
      this.status.lastError = String((err && err.message) || err);
      this._kill();
      throw err;
    }
  }

  _kill() {
    const proc = this.proc;
    this.proc = null;
    this.docOpened = false;
    // Synchronous: callers (timeout, shutdown) must see 'stopped'
    // immediately — the proc 'exit' event only fires afterwards, and
    // onExit early-returns once proc is null.
    this.status.state = 'stopped';
    if (proc) {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }
    for (const [id, { reject }] of this.pending) {
      this.pending.delete(id);
      reject(new Error('pyright server stopped'));
    }
  }

  /** Stop the server (tests / shutdown). No-op when not running. */
  async shutdown() {
    if (!this.proc) return;
    try { this._notify('shutdown', null); } catch { /* gone */ }
    try { this._notify('exit', null); } catch { /* gone */ }
    this._kill();
  }

  // ---- JSON-RPC framing ----

  _send(msg) {
    if (!this.proc) throw new Error('pyright server not running');
    const body = JSON.stringify(msg);
    this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  _notify(method, params) {
    this._send({ jsonrpc: '2.0', method, params });
  }

  _request(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const err = new Error(`pyright request timed out: ${method}`);
        // A wedged server never recovers mid-request — kill it so the
        // next request starts fresh instead of queueing behind the wedge.
        this._kill();
        reject(err);
      }, timeoutMs ?? this.timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const idx = this.buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = this.buf.slice(0, idx).toString('utf8');
      const m = /Content-Length: (\d+)/i.exec(head);
      if (!m) { this.buf = this.buf.slice(idx + 4); continue; }
      const len = Number(m[1]);
      if (this.buf.length < idx + 4 + len) return;
      const body = this.buf.slice(idx + 4, idx + 4 + len).toString('utf8');
      this.buf = this.buf.slice(idx + 4 + len);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      this._onMessage(msg);
    }
  }

  _onMessage(msg) {
    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(`pyright error: ${JSON.stringify(msg.error).slice(0, 300)}`));
      else resolve(msg.result);
      return;
    }
    if (msg.id != null && msg.method) {
      // Server → client request (e.g. window/workDoneProgress/create,
      // client/registerCapability). Pyright only needs an acknowledgement.
      try { this._send({ jsonrpc: '2.0', id: msg.id, result: null }); } catch { /* gone */ }
    }
    // Notifications (publishDiagnostics, logMessage, …) need no reply.
  }

  // ---- completion ----

  /**
   * Complete at (line, column) in `code` — same contract as the Jedi
   * path: line is 1-based, column is 0-based chars-before-cursor on
   * that line (JS string units, matching the editor caret). Returns
   * [{name, type, description}] (≤50), or throws on server failure
   * (the caller falls back to Jedi). Requests are serialised so a
   * didChange can never overtake an in-flight completion.
   */
  complete(code, line, column) {
    const run = this.queue.then(() => this._completeInner(code, line, column));
    // The queue must never stick on a rejection.
    this.queue = run.catch(() => {});
    return run;
  }

  async _completeInner(code, line, column) {
    await this.start();
    const uri = this.docUri;
    this.docVersion += 1;
    if (!this.docOpened) {
      this._notify('textDocument/didOpen', {
        textDocument: { uri, languageId: 'python', version: this.docVersion, text: code },
      });
      this.docOpened = true;
    } else {
      this._notify('textDocument/didChange', {
        textDocument: { uri, version: this.docVersion },
        contentChanges: [{ text: code }],
      });
    }
    const result = await this._request('textDocument/completion', {
      textDocument: { uri },
      // LSP positions are 0-based lines; character is UTF-16 units,
      // matching the editor caret (JS string indices).
      position: { line: line - 1, character: column },
    });
    const items = Array.isArray(result) ? result : (result?.items ?? []);
    return items
      .slice(0, PYRIGHT_MAX_COMPLETIONS)
      .map(mapCompletionItem)
      .filter((c) => c.name);
  }
}

/** The process-wide client (one server for the whole app). */
export const pyrightClient = new PyrightClient();

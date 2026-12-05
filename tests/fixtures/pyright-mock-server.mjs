#!/usr/bin/env node
// Mock pyright language server for unit tests (tests/pyrightClient.test.js).
// Speaks LSP over stdio: answers `initialize`, records didOpen/didChange,
// answers `textDocument/completion` with canned items, and — to prove the
// client answers server→client requests — sends one
// `window/workDoneProgress/create` request after `initialized` and records
// whether a response with its id arrives (in MOCK_PROGRESS_RESPONSE).
// Behaviour is driven by env:
//   MOCK_COMPLETION_ITEMS: JSON array of LSP completion items (default:
//     [{label:'backward',kind:2,detail:'def backward() -> None'}, ...])
//   MOCK_NEVER_COMPLETE: '1' → never answer textDocument/completion
//   MOCK_PROGRESS_RESPONSE: file path to write 'yes'/'no' into once the
//     progress request is answered (or 2s after sending, if unanswered).
import fs from 'node:fs';

let buf = Buffer.alloc(0);
let progressAnswered = false;
const items = (() => {
  try { return JSON.parse(process.env.MOCK_COMPLETION_ITEMS || ''); } catch { return null; }
})() || [
  { label: 'backward', kind: 2, detail: 'def backward() -> None' },
  { label: 'log', kind: 2, detail: 'def log(self) -> Tensor' },
  { label: 'mean', kind: 2, detail: 'def mean(self) -> Tensor' },
  { label: 'torch', kind: 9, detail: 'module torch' },
];
const neverComplete = process.env.MOCK_NEVER_COMPLETE === '1';
const progressFile = process.env.MOCK_PROGRESS_RESPONSE || '';

function send(msg) {
  const body = JSON.stringify(msg);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}

function onMessage(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
    return;
  }
  if (msg.method === 'initialized') {
    // Server→client request: the client must answer with a result.
    send({ jsonrpc: '2.0', id: 999, method: 'window/workDoneProgress/create', params: { token: 'mock-progress' } });
    setTimeout(() => {
      if (progressFile) fs.writeFileSync(progressFile, progressAnswered ? 'yes' : 'no');
    }, 2000);
    return;
  }
  if (msg.method === 'textDocument/completion') {
    if (neverComplete) return; // client must time out
    send({ jsonrpc: '2.0', id: msg.id, result: items });
    return;
  }
  if (msg.id != null && msg.method === undefined) {
    // Response to our progress request.
    if (msg.id === 999) progressAnswered = true;
    return;
  }
  // didOpen / didChange / shutdown / exit and anything else: ignore.
}

process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const idx = buf.indexOf('\r\n\r\n');
    if (idx === -1) return;
    const head = buf.slice(0, idx).toString();
    const m = /Content-Length: (\d+)/i.exec(head);
    if (!m) { buf = buf.slice(idx + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) return;
    const body = buf.slice(idx + 4, idx + 4 + len).toString();
    buf = buf.slice(idx + 4 + len);
    try { onMessage(JSON.parse(body)); } catch { /* ignore */ }
  }
});

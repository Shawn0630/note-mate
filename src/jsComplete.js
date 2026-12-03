// JavaScript completion via the TypeScript compiler API (in-process
// LanguageService). No code is executed: the service parses the file
// and infers types statically, the same way an editor's IntelliSense
// does — so a declared array's methods, an object's own properties
// and names defined earlier in the notebook all complete.
//
// One persistent service: the document text is swapped per request.
// The swap and the query are synchronous with no await between them,
// so concurrent requests cannot interleave. The lib files (lib.d.ts
// and friends) are parsed once; only the notebook file re-parses per
// request.
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';

const FILE_NAME = 'notebook-cell.js'; // virtual file, never written

let docText = '';
let docVersion = 0;
const libSnapshots = new Map(); // lib file path -> ScriptSnapshot

const host = {
  getCompilationSettings: () => ({
    allowJs: true,
    checkJs: false,
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    strict: false,
    lib: ['lib.es2020.d.ts', 'lib.dom.d.ts'],
  }),
  getScriptFileNames: () => [FILE_NAME],
  getScriptVersion: (fileName) => (fileName === FILE_NAME ? String(docVersion) : '0'),
  getScriptSnapshot: (fileName) => {
    if (fileName === FILE_NAME) return ts.ScriptSnapshot.fromString(docText);
    if (libSnapshots.has(fileName)) return libSnapshots.get(fileName);
    try {
      const snap = ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8'));
      libSnapshots.set(fileName, snap);
      return snap;
    } catch {
      return undefined;
    }
  },
  getCurrentDirectory: () => process.cwd(),
  getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
  fileExists: (fileName) => fileName === FILE_NAME || fs.existsSync(fileName),
  readFile: (fileName) => {
    if (fileName === FILE_NAME) return docText;
    try {
      return fs.readFileSync(fileName, 'utf8');
    } catch {
      return undefined;
    }
  },
  readDirectory: (...args) => ts.sys.readDirectory(...args),
  directoryExists: (dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  },
  getDirectories: (dir) => {
    try {
      return fs.readdirSync(dir).filter((name) => {
        try {
          return fs.statSync(path.join(dir, name)).isDirectory();
        } catch {
          return false;
        }
      });
    } catch {
      return [];
    }
  },
};

const service = ts.createLanguageService(host);

// Kinds the popup shows as 'variable' (TS reports var/let/const).
const KIND_AS_VARIABLE = new Set(['var', 'let', 'const']);

// Globals the service may complete members on with no declaration in
// the notebook (console, Math, JSON, ...).
const KNOWN_GLOBALS = new Set([
  'console', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number',
  'Boolean', 'Symbol', 'BigInt', 'Promise', 'Map', 'Set', 'WeakMap',
  'WeakSet', 'Date', 'RegExp', 'Error', 'parseInt', 'parseFloat',
  'isNaN', 'isFinite', 'document', 'window', 'globalThis', 'process',
  'Buffer', 'require', 'module', 'exports', 'setTimeout', 'setInterval',
  'clearTimeout', 'clearInterval', 'fetch', 'URL', 'URLSearchParams',
  'Intl', 'Reflect', 'Proxy', 'ArrayBuffer', 'DataView',
]);

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The identifier right before the final dot on the cursor line, when
// it is a lone receiver — null for literals, calls, and chains
// (`a.b.` leaves the real type resolution to the service).
function loneReceiver(code, line, column) {
  const before = code.split('\n')[line - 1].slice(0, column);
  const m = before.match(/([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)?$/);
  if (!m) return null;
  const prev = before.slice(0, before.lastIndexOf(m[1])).trimEnd();
  if (prev.endsWith('.')) return null; // part of a chain
  return m[1];
}

// Completions at (line, column) — line 1-based, column 0-based chars
// before the cursor on that line. Returns [{name, type, description}]
// in the LanguageService's order, capped at 50; [] on any failure
// (including a bad position). Never throws.
export function completeJavaScript(code, line, column) {
  if (typeof code !== 'string' || !code.trim() || !Number.isInteger(line) || !Number.isInteger(column)) return [];
  const lines = code.split('\n');
  if (line < 1 || line > lines.length || column < 0 || column > lines[line - 1].length) return [];
  const offset = lines.slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0) + column;
  // An undeclared lone receiver has no type, so the service falls back
  // to the 50 globals — noise. Only ask it when the name is mentioned
  // elsewhere in the notebook (declaration or use) or is a known
  // global; a bare prefix (Ctrl+Space) has no receiver and skips this.
  const receiver = loneReceiver(code, line, column);
  if (receiver && !KNOWN_GLOBALS.has(receiver)) {
    const beforeCursor = code.slice(0, offset);
    const stripped = beforeCursor.replace(
      new RegExp(`${escapeRegExp(receiver)}\\s*\\.\\s*(?:[A-Za-z_$][\\w$]*)?$`), '');
    const rest = stripped + code.slice(offset);
    if (!new RegExp(`\\b${escapeRegExp(receiver)}\\b`).test(rest)) return [];
  }
  docText = code;
  docVersion++;
  let result;
  try {
    result = service.getCompletionsAtPosition(FILE_NAME, offset, {});
  } catch {
    return [];
  }
  if (!result || !Array.isArray(result.entries)) return [];
  return result.entries.slice(0, 50).map((entry) => ({
    name: entry.name,
    type: KIND_AS_VARIABLE.has(entry.kind) ? 'variable' : (entry.kind ?? ''),
    description: entry.labelDetails?.description ?? '',
  }));
}

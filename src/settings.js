// Admin-persisted settings (data/settings.json — gitignored like the
// rest of data/). Read at request time, so an Admin change takes effect
// without a restart (same pattern as OLLAMA_HOST, which is read per
// request in server.js). Pure helpers + file IO. Unit-tested in
// tests/settings.test.js.
//
// Today the only setting is the Python completion engine; the store is
// a plain object so more settings can be added without a migration.

import fs from 'node:fs/promises';
import path from 'node:path';

/** The settings file, relative to DATA_DIR. */
export const SETTINGS_FILE = 'settings.json';

/** The Python completion engines the Admin page offers. */
export const COMPLETION_ENGINES = ['jedi', 'pyright'];

/** Defaults: Jedi — the behaviour shipped since 1d08ff2. */
export const DEFAULT_SETTINGS = Object.freeze({ version: 1, completionEngine: 'jedi' });

/** Validate + normalise a raw settings object; unknown/invalid values
    fall back to the defaults (never throw — a corrupt file must not
    break the server). */
export function normalizeSettings(raw) {
  const out = { ...DEFAULT_SETTINGS };
  if (raw && typeof raw === 'object') {
    if (COMPLETION_ENGINES.includes(raw.completionEngine)) out.completionEngine = raw.completionEngine;
    if (Number.isInteger(raw.version) && raw.version > 0) out.version = raw.version;
  }
  return out;
}

/** Load the settings (defaults when absent/corrupt). */
export async function loadSettings(dataDir) {
  try {
    const raw = await fs.readFile(path.join(dataDir, SETTINGS_FILE), 'utf8');
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Persist a settings patch (read-modify-write, atomic via tmp +
    rename, same as recordInstalledPackages). Returns the normalised
    settings. Unknown keys are dropped; an invalid completionEngine is
    rejected with an Error (the caller turns it into a 400). */
export async function saveSettings(dataDir, patch) {
  if (patch && typeof patch === 'object' && 'completionEngine' in patch
      && !COMPLETION_ENGINES.includes(patch.completionEngine)) {
    throw new Error(`completionEngine must be one of: ${COMPLETION_ENGINES.join(', ')}`);
  }
  const current = await loadSettings(dataDir);
  const next = normalizeSettings({ ...current, ...(patch ?? {}) });
  const tmp = path.join(dataDir, `${SETTINGS_FILE}.tmp`);
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  await fs.rename(tmp, path.join(dataDir, SETTINGS_FILE));
  return next;
}

// Unit tests for the Admin settings store (src/settings.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  loadSettings, saveSettings, normalizeSettings, DEFAULT_SETTINGS,
} from '../src/settings.js';

const tmpDir = async () => fs.mkdtemp(path.join(os.tmpdir(), 'nm-settings-'));

test('normalizeSettings: defaults for empty/invalid input', () => {
  assert.deepEqual(normalizeSettings(undefined), { version: 1, completionEngine: 'jedi' });
  assert.deepEqual(normalizeSettings(null), { version: 1, completionEngine: 'jedi' });
  assert.deepEqual(normalizeSettings({}), { version: 1, completionEngine: 'jedi' });
  assert.deepEqual(normalizeSettings({ completionEngine: 'pyright' }), { version: 1, completionEngine: 'pyright' });
  assert.deepEqual(normalizeSettings({ completionEngine: 'pylance' }), { version: 1, completionEngine: 'jedi' });
  assert.deepEqual(normalizeSettings({ completionEngine: 'pyright', unknownKey: 1 }), { version: 1, completionEngine: 'pyright' });
});

test('loadSettings: defaults when the file is absent or corrupt', async () => {
  const dir = await tmpDir();
  assert.deepEqual(await loadSettings(dir), { ...DEFAULT_SETTINGS });
  await fs.writeFile(path.join(dir, 'settings.json'), 'not json{', 'utf8');
  assert.deepEqual(await loadSettings(dir), { ...DEFAULT_SETTINGS });
  await fs.rm(dir, { recursive: true, force: true });
});

test('saveSettings: persists the engine and round-trips; invalid engine is a 400-style error', async () => {
  const dir = await tmpDir();
  const saved = await saveSettings(dir, { completionEngine: 'pyright' });
  assert.equal(saved.completionEngine, 'pyright');
  assert.deepEqual(await loadSettings(dir), { version: 1, completionEngine: 'pyright' });
  // Unknown keys are dropped, the saved engine is preserved.
  const saved2 = await saveSettings(dir, { unknownKey: 'x' });
  assert.equal(saved2.completionEngine, 'pyright');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8')), { version: 1, completionEngine: 'pyright' });
  await assert.rejects(saveSettings(dir, { completionEngine: 'pylance' }), /completionEngine must be/);
  assert.deepEqual(await loadSettings(dir), { version: 1, completionEngine: 'pyright' });
  await fs.rm(dir, { recursive: true, force: true });
});

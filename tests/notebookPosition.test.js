import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  notebookPositionKey, emptyNotebookPositionStore, parseNotebookPositionStore,
  recordNotebookPosition, notebookPositionFor, resolveNotebookPosition,
  notebookCellFingerprint,
} from '../public/notebookPosition.js';

test('notebookPositionKey: per-project localStorage key', () => {
  assert.equal(notebookPositionKey('understanding-deep-learning'), 'nm-notebook-position:understanding-deep-learning');
});

test('emptyNotebookPositionStore: no positions', () => {
  assert.deepEqual(emptyNotebookPositionStore(), { positions: {} });
});

test('parseNotebookPositionStore: valid store passes through', () => {
  const store = parseNotebookPositionStore(JSON.stringify({
    positions: {
      'note:py-demo.ipynb': { id: 'abc123', index: 5, fingerprint: 'import json' },
      'lab:ch1/lab-a.ipynb': { index: 2 },
    },
  }));
  assert.deepEqual(store, {
    positions: {
      'note:py-demo.ipynb': { id: 'abc123', index: 5, fingerprint: 'import json' },
      'lab:ch1/lab-a.ipynb': { index: 2 },
    },
  });
});

test('parseNotebookPositionStore: corrupt / wrong-typed input falls back to empty', () => {
  assert.deepEqual(parseNotebookPositionStore('not json'), emptyNotebookPositionStore());
  assert.deepEqual(parseNotebookPositionStore(''), emptyNotebookPositionStore());
  assert.deepEqual(parseNotebookPositionStore(null), emptyNotebookPositionStore());
  assert.deepEqual(parseNotebookPositionStore(undefined), emptyNotebookPositionStore());
  assert.deepEqual(parseNotebookPositionStore(42), emptyNotebookPositionStore());
  assert.deepEqual(parseNotebookPositionStore([1, 2]), emptyNotebookPositionStore());
  assert.deepEqual(parseNotebookPositionStore(JSON.stringify({ positions: 'nope' })), emptyNotebookPositionStore());
});

test('parseNotebookPositionStore: bad entries dropped, good ones kept', () => {
  const store = parseNotebookPositionStore(JSON.stringify({
    positions: {
      'note:a.ipynb': { index: 5, fingerprint: 'import json' },
      'note:b.ipynb': { index: -1 },
      'note:c.ipynb': { index: 2.5 },
      'note:d.ipynb': { index: '3' },
      'note:e.ipynb': { id: '', index: 1 },
      'bad key': { index: 4 },
      'note:f.ipynb': 'nope',
      'note:g.ipynb': { index: 0 },
    },
  }));
  assert.deepEqual(store.positions, {
    'note:a.ipynb': { index: 5, fingerprint: 'import json' },
    'note:d.ipynb': { index: 3 },
    'note:e.ipynb': { index: 1 },
    'note:g.ipynb': { index: 0 },
  });
});

test('notebookCellFingerprint: first 40 chars, empty source has none', () => {
  assert.equal(notebookCellFingerprint('import json\n'), 'import json\n');
  assert.equal(notebookCellFingerprint('x'.repeat(100)), 'x'.repeat(40));
  assert.equal(notebookCellFingerprint(''), '');
  assert.equal(notebookCellFingerprint(null), '');
});

test('recordNotebookPosition: per-notebook cells accumulate independently', () => {
  let store = emptyNotebookPositionStore();
  store = recordNotebookPosition(store, { key: 'note:a.ipynb', cell: { id: 'id-1', index: 5, fingerprint: 'import json' } });
  assert.deepEqual(store, { positions: { 'note:a.ipynb': { id: 'id-1', index: 5, fingerprint: 'import json' } } });
  store = recordNotebookPosition(store, { key: 'lab:ch1/b.ipynb', cell: { index: 2 } });
  assert.deepEqual(store.positions, {
    'note:a.ipynb': { id: 'id-1', index: 5, fingerprint: 'import json' },
    'lab:ch1/b.ipynb': { index: 2 },
  });
  // Re-viewing the first notebook at a new cell: the other keeps its cell.
  store = recordNotebookPosition(store, { key: 'note:a.ipynb', cell: { id: 'id-1', index: 6, fingerprint: 'import json' } });
  assert.deepEqual(store.positions['lab:ch1/b.ipynb'], { index: 2 });
  assert.equal(store.positions['note:a.ipynb'].index, 6);
});

test('recordNotebookPosition: invalid key / cell ignored, input untouched', () => {
  const before = recordNotebookPosition(emptyNotebookPositionStore(), { key: 'note:a.ipynb', cell: { index: 5 } });
  const snapshot = JSON.stringify(before);
  assert.deepEqual(recordNotebookPosition(before, { key: '', cell: { index: 1 } }), before);
  assert.deepEqual(recordNotebookPosition(before, { key: 'note:a.ipynb', cell: { index: -1 } }), before);
  assert.deepEqual(recordNotebookPosition(before, { key: 'note:a.ipynb', cell: { index: 1.5 } }), before);
  assert.deepEqual(recordNotebookPosition(before, { key: 'note:a.ipynb' }), before);
  assert.equal(JSON.stringify(before), snapshot);
});

test('notebookPositionFor: stored position or null', () => {
  const store = recordNotebookPosition(emptyNotebookPositionStore(), { key: 'note:a.ipynb', cell: { index: 5 } });
  assert.deepEqual(notebookPositionFor(store, 'note:a.ipynb'), { index: 5 });
  assert.equal(notebookPositionFor(store, 'note:b.ipynb'), null);
  assert.equal(notebookPositionFor(store, ''), null);
  assert.equal(notebookPositionFor(null, 'note:a.ipynb'), null);
});

const cellsWith = (sources, ids = []) => sources.map((s, i) => ({
  id: ids[i] || undefined,
  fingerprint: notebookCellFingerprint(s),
}));

test('resolveNotebookPosition: nothing stored -> null; no cells -> null', () => {
  const store = emptyNotebookPositionStore();
  assert.equal(resolveNotebookPosition(store, 'note:a.ipynb', cellsWith(['a', 'b'])), null);
  const stored = recordNotebookPosition(store, { key: 'note:a.ipynb', cell: { index: 1 } });
  assert.equal(resolveNotebookPosition(stored, 'note:a.ipynb', []), null);
});

test('resolveNotebookPosition: stored id wins even after the cell moved', () => {
  const stored = recordNotebookPosition(emptyNotebookPositionStore(), {
    key: 'note:a.ipynb', cell: { id: 'cell-9', index: 2, fingerprint: 'print(9)' },
  });
  // Two cells inserted above: the cell is now at index 4, same id.
  const cells = cellsWith(['x = 1', 'y = 2', 'print(1)', 'print(2)', 'print(9)', 'print(3)'], [undefined, undefined, undefined, undefined, 'cell-9']);
  assert.equal(resolveNotebookPosition(stored, 'note:a.ipynb', cells), 4);
});

test('resolveNotebookPosition: id gone, same source near the old index', () => {
  const stored = recordNotebookPosition(emptyNotebookPositionStore(), {
    key: 'note:a.ipynb', cell: { id: 'gone', index: 5, fingerprint: 'model = nn.Linear(10, 2)' },
  });
  // The cell was deleted and re-added two slots down (ids are new now).
  const cells = cellsWith(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'model = nn.Linear(10, 2)', 'h']);
  assert.equal(resolveNotebookPosition(stored, 'note:a.ipynb', cells), 7);
  // Same source, but only far away (outside the ±10 window): falls back
  // to the clamped index instead of jumping across the notebook.
  const far = cellsWith(Array.from({ length: 20 }, (_, i) => `cell ${i}`));
  far[19] = { fingerprint: 'model = nn.Linear(10, 2)' };
  assert.equal(resolveNotebookPosition(stored, 'note:a.ipynb', far), 5);
});

test('resolveNotebookPosition: deleted cell, nothing like it -> clamped index', () => {
  const stored = recordNotebookPosition(emptyNotebookPositionStore(), {
    key: 'note:a.ipynb', cell: { index: 8, fingerprint: 'gone for good' },
  });
  // Notebook shrank to 4 cells: clamp to the last one.
  assert.equal(resolveNotebookPosition(stored, 'note:a.ipynb', cellsWith(['a', 'b', 'c', 'd'])), 3);
  // Notebook still long: the old index itself.
  assert.equal(resolveNotebookPosition(stored, 'note:a.ipynb', cellsWith(Array.from({ length: 12 }, (_, i) => `c${i}`))), 8);
});

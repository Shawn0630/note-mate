import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampNavWidth, clampRightWidth, splitReadingNotebook, gridTemplate,
  sanitizeWidths, sanitizePanels, sanitizeRightTab, matchPreset, defaultPanels,
  migrateLayoutModeName,
  clampZoom, zoomStep, zoomFromWheel, zoomFromGesture, zoomPercent,
  fitScale, firstFreeName, PANE_DEFAULTS,
  sanitizePopoutMode, parsePopoutPane, effectivePanels,
  clampFloatRect, defaultFloatRect, sanitizeFloating,
} from '../public/readerLayout.js';

test('clamps: nav 180–480, right column 280–560', () => {
  assert.equal(clampNavWidth(100), 180);
  assert.equal(clampNavWidth(248), 248);
  assert.equal(clampNavWidth(900), 480);
  assert.equal(clampRightWidth(100), 280);
  assert.equal(clampRightWidth(340), 340);
  assert.equal(clampRightWidth(900), 560);
});

test('splitReadingNotebook: drag clamps each side to its minimum', () => {
  // Total 1000px: reading dragged to 800 leaves notebook 200 < 300 → clamp.
  let s = splitReadingNotebook(800, 1000);
  assert.ok(Math.abs(s.readingFr - 0.7) < 1e-9);
  assert.ok(Math.abs(s.notebookFr - 0.3) < 1e-9);
  // Reading dragged to 100 leaves it < 300 → clamp to 300.
  s = splitReadingNotebook(100, 1000);
  assert.ok(Math.abs(s.readingFr - 0.3) < 1e-9);
  assert.ok(Math.abs(s.notebookFr - 0.7) < 1e-9);
  // Fractions sum to 1.
  s = splitReadingNotebook(555, 1000);
  assert.ok(Math.abs(s.readingFr + s.notebookFr - 1) < 1e-9);
  // Too-narrow total → even split.
  s = splitReadingNotebook(400, 500);
  assert.deepEqual(s, { readingFr: 0.5, notebookFr: 0.5 });
});

test('gridTemplate: 9 columns (activity bars at both edges), hidden panes and dividers collapse to 0', () => {
  const notetaking = gridTemplate(
    { nav: false, reading: true, notebook: true, right: false },
    { ...PANE_DEFAULTS },
  );
  assert.equal(notetaking, '48px 0px 0px minmax(0, 0.5fr) 7px minmax(0, 0.5fr) 0px 0px 48px');
  // Reading: the single reading track takes the full width (1fr — a lone
  // 0.5fr track would only take half the container, see gridTemplate).
  const reading = gridTemplate(
    { nav: false, reading: true, notebook: false, right: false },
    { ...PANE_DEFAULTS },
  );
  assert.equal(reading, '48px 0px 0px minmax(0, 1fr) 0px 0px 0px 0px 48px');
  // Navigation: nav + reading alone also gives reading the full remainder.
  const navigation = gridTemplate(
    { nav: true, reading: true, notebook: false, right: false },
    { ...PANE_DEFAULTS },
  );
  assert.equal(navigation, '48px 248px 7px minmax(0, 1fr) 0px 0px 0px 0px 48px');
  const ai = gridTemplate(
    { nav: false, reading: true, notebook: true, right: true },
    { nav: 248, readingFr: 0.6, notebookFr: 0.4, right: 340 },
  );
  assert.equal(ai, '48px 0px 0px minmax(0, 0.6fr) 7px minmax(0, 0.4fr) 7px 340px 48px');
  const nav = gridTemplate(
    { nav: true, reading: true, notebook: false, right: false },
    { nav: 200, readingFr: 0.5, notebookFr: 0.5, right: 340 },
  );
  assert.equal(nav, '48px 200px 7px minmax(0, 1fr) 0px 0px 0px 0px 48px');
  // Reading hidden but notebook shown: no divider between nav and notebook.
  const noRead = gridTemplate(
    { nav: true, reading: false, notebook: true, right: false },
    { ...PANE_DEFAULTS },
  );
  assert.equal(noRead, '48px 248px 0px 0px 0px minmax(0, 1fr) 0px 0px 48px');
  // Right column with the notebook off: reading takes 1fr, the column
  // still sits at the right edge (no divider — the notebook is gone).
  const rightNoNotebook = gridTemplate(
    { nav: false, reading: true, notebook: false, right: true },
    { ...PANE_DEFAULTS },
  );
  assert.equal(rightNoNotebook, '48px 0px 0px minmax(0, 1fr) 0px 0px 0px 340px 48px');
  // A pop-out window hides the activity bars: both bar tracks collapse.
  const popout = gridTemplate(
    { nav: false, reading: true, notebook: true, right: false },
    { ...PANE_DEFAULTS },
    { bars: false },
  );
  assert.equal(popout, '0px 0px 0px minmax(0, 0.5fr) 7px minmax(0, 0.5fr) 0px 0px 0px');
});

test('matchPreset: exact matches only, else null', () => {
  assert.equal(matchPreset({ nav: false, reading: true, notebook: false, right: false }), 'reading');
  assert.equal(matchPreset({ nav: true, reading: true, notebook: false, right: false }), 'navigation');
  assert.equal(matchPreset({ nav: false, reading: true, notebook: true, right: false }), 'notetaking');
  assert.equal(matchPreset({ nav: false, reading: true, notebook: true, right: true }), 'ai');
  assert.equal(matchPreset({ nav: true, reading: true, notebook: true, right: false }), null);
  assert.equal(matchPreset(defaultPanels()), 'notetaking');
  assert.equal(defaultPanels().right, false);
});

test('migrateLayoutModeName: stored focus migrates to notetaking', () => {
  assert.equal(migrateLayoutModeName('focus'), 'notetaking');
  assert.equal(migrateLayoutModeName('Focus'), 'notetaking');
  assert.equal(migrateLayoutModeName('notetaking'), 'notetaking');
  assert.equal(migrateLayoutModeName('reading'), 'reading');
  assert.equal(migrateLayoutModeName('navigation'), 'navigation');
  assert.equal(migrateLayoutModeName('ai'), 'ai');
  assert.equal(migrateLayoutModeName('custom'), null);
  assert.equal(migrateLayoutModeName('bogus'), null);
  assert.equal(migrateLayoutModeName(null), null);
});

test('sanitizeWidths / sanitizePanels: bad stored values fall back', () => {
  assert.deepEqual(sanitizeWidths(null), PANE_DEFAULTS);
  assert.deepEqual(sanitizeWidths({ nav: 5, right: 9999, readingFr: 2, notebookFr: 2 }), {
    nav: 180, right: 560, readingFr: 0.5, notebookFr: 0.5,
  });
  assert.deepEqual(sanitizePanels(null), defaultPanels());
  assert.deepEqual(
    sanitizePanels({ nav: true, reading: true, notebook: false, right: true, bogus: 1 }),
    { nav: true, reading: true, notebook: false, right: true },
  );
  assert.deepEqual(
    sanitizePanels({ nav: false, reading: true, notebook: true, right: false }),
    { nav: false, reading: true, notebook: true, right: false },
  );
});

test('migration: old ai/files layouts fold into the right column', () => {
  // Widths: the wider of the two old widths, clamped to the column range.
  assert.equal(sanitizeWidths({ ai: 400, files: 260 }).right, 400);
  assert.equal(sanitizeWidths({ files: 260 }).right, 280); // 260 < the column minimum
  assert.equal(sanitizeWidths({ ai: 9999, files: 5 }).right, 560);
  assert.equal(sanitizeWidths({ ai: 100, files: 100 }).right, 280);
  // Panels: the column is on when either old pane was on.
  assert.deepEqual(
    sanitizePanels({ nav: false, reading: true, notebook: true, ai: true, files: false }),
    { nav: false, reading: true, notebook: true, right: true },
  );
  assert.deepEqual(
    sanitizePanels({ nav: false, reading: true, notebook: true, ai: false, files: true }),
    { nav: false, reading: true, notebook: true, right: true },
  );
  assert.deepEqual(
    sanitizePanels({ nav: false, reading: true, notebook: true, ai: false, files: false }),
    { nav: false, reading: true, notebook: true, right: false },
  );
  // Right tab: a stored rightTab wins; an old layout follows its panels.
  assert.equal(sanitizeRightTab({ rightTab: 'files' }), 'files');
  assert.equal(sanitizeRightTab({ rightTab: 'bogus', panels: { ai: true } }), 'ai');
  assert.equal(sanitizeRightTab({ panels: { ai: true } }), 'ai');
  assert.equal(sanitizeRightTab({ panels: { files: true } }), 'files');
  assert.equal(sanitizeRightTab({ panels: {} }), 'ai');
  assert.equal(sanitizeRightTab(null), 'ai');
});

test('zoom: steps, wheel, gesture, clamps, percent', () => {
  assert.equal(zoomStep(1, 1), 1.25);
  assert.equal(zoomStep(1, -1), 0.8);
  assert.equal(zoomStep(3, 1), 3);
  assert.equal(zoomStep(0.5, -1), 0.5);
  assert.equal(zoomPercent(1.25), 125);
  assert.equal(zoomPercent(0.8), 80);
  // Wheel: negative deltaY zooms in, positive zooms out, smoothly.
  assert.ok(zoomFromWheel(1, -100) > 1 && zoomFromWheel(1, -100) < 1.3);
  assert.ok(zoomFromWheel(1, 100) < 1 && zoomFromWheel(1, 100) > 0.8);
  assert.equal(zoomFromWheel(3, -500), 3);
  assert.equal(zoomFromWheel(0.5, 500), 0.5);
  // Gesture scale is relative to the gesture start.
  assert.equal(zoomFromGesture(1, 2), 2);
  assert.equal(zoomFromGesture(1.5, 0.5), 0.75);
  assert.equal(clampZoom(NaN), 1);
});

test('fitScale: usable width over page width, clamped 0.5–2', () => {
  assert.equal(fitScale(612, 612), 1);
  assert.equal(fitScale(1224, 612), 2);
  assert.equal(fitScale(2000, 612), 2);
  assert.equal(fitScale(100, 612), 0.5);
  assert.equal(fitScale(0, 612), 0.5);
  assert.equal(fitScale(600, 0), 1);
});

test('firstFreeName: first free suffix wins', () => {
  assert.equal(firstFreeName([], 'note', '.md'), 'note.md');
  assert.equal(firstFreeName(['note.md'], 'note', '.md'), 'note-2.md');
  assert.equal(firstFreeName(['note.md', 'note-2.md'], 'note', '.md'), 'note-3.md');
  assert.equal(firstFreeName(['scratch.ipynb'], 'scratch', '.ipynb'), 'scratch-2.ipynb');
  assert.equal(firstFreeName([], '  ', '.md'), 'untitled.md');
});

test('popout mode: sanitize falls back to floating', () => {
  assert.equal(sanitizePopoutMode('floating'), 'floating');
  assert.equal(sanitizePopoutMode('window'), 'window');
  assert.equal(sanitizePopoutMode('ask'), 'ask');
  assert.equal(sanitizePopoutMode('Window'), 'window');
  assert.equal(sanitizePopoutMode('bogus'), 'floating');
  assert.equal(sanitizePopoutMode(null), 'floating');
  assert.equal(sanitizePopoutMode(undefined), 'floating');
});

test('parsePopoutPane: only a ?popout=<pane> names a pop-out', () => {
  assert.equal(parsePopoutPane('#/project/x?popout=notebook'), 'notebook');
  assert.equal(parsePopoutPane('#/project/x?popout=ai'), 'ai');
  assert.equal(parsePopoutPane('#/project/x'), null);
  assert.equal(parsePopoutPane('#/project/x?popout=bogus'), null);
  assert.equal(parsePopoutPane('#/project/x?popout='), null);
  assert.equal(parsePopoutPane(''), null);
  assert.equal(parsePopoutPane(null), null);
});

test('effectivePanels: floating and window-popped panes leave the grid', () => {
  const all = { nav: true, reading: true, notebook: true, right: true };
  assert.deepEqual(effectivePanels(all, {}, {}), all);
  assert.deepEqual(
    effectivePanels(all, { notebook: { left: 0, top: 0, width: 300, height: 300 } }, {}),
    { nav: true, reading: true, notebook: false, right: true },
  );
  // A window-popped AI tab leaves a placeholder body in the right
  // column, so the track stays (the Files tab is still there).
  assert.deepEqual(
    effectivePanels(all, {}, { ai: {} }),
    { nav: true, reading: true, notebook: true, right: true },
  );
  // One floating tab leaves the track (the other tab stays docked);
  // both floating collapses it.
  assert.deepEqual(
    effectivePanels(all, { ai: { left: 0, top: 0, width: 340, height: 400 } }, {}),
    { nav: true, reading: true, notebook: true, right: true },
  );
  assert.deepEqual(
    effectivePanels(all, {
      ai: { left: 0, top: 0, width: 340, height: 400 },
      files: { left: 0, top: 0, width: 260, height: 400 },
    }, {}),
    { nav: true, reading: true, notebook: true, right: false },
  );
  // The toggles still see the pane as on — only the grid loses it.
  assert.deepEqual(
    effectivePanels(null, { nav: { left: 0, top: 0, width: 200, height: 200 } }, {}),
    { nav: false, reading: true, notebook: true, right: false },
  );
});

test('clampFloatRect: inside the viewport, minimums honoured, bar grabbable', () => {
  const vp = { width: 1600, height: 950 };
  assert.deepEqual(
    clampFloatRect({ left: 100, top: 80, width: 500, height: 400 }, vp, 300, 160),
    { left: 100, top: 80, width: 500, height: 400 },
  );
  // Too small → floored at the minimums.
  assert.deepEqual(
    clampFloatRect({ left: 100, top: 80, width: 50, height: 40 }, vp, 300, 160),
    { left: 100, top: 80, width: 300, height: 160 },
  );
  // Too big → capped at the viewport.
  assert.deepEqual(
    clampFloatRect({ left: 0, top: 0, width: 3000, height: 2000 }, vp, 300, 160),
    { left: 0, top: 0, width: 1600, height: 950 },
  );
  // Off the right / bottom edge → pulled back so 120px of width and the
  // 40px bar stay on screen.
  assert.deepEqual(
    clampFloatRect({ left: 2000, top: 1200, width: 500, height: 400 }, vp, 300, 160),
    { left: 1480, top: 910, width: 500, height: 400 },
  );
  // Off the left edge → at most width-120 may hang off.
  assert.deepEqual(
    clampFloatRect({ left: -900, top: 80, width: 500, height: 400 }, vp, 300, 160),
    { left: -380, top: 80, width: 500, height: 400 },
  );
  // Negative top → clamped to 0.
  assert.deepEqual(
    clampFloatRect({ left: 100, top: -50, width: 500, height: 400 }, vp, 300, 160),
    { left: 100, top: 0, width: 500, height: 400 },
  );
});

test('defaultFloatRect: a pane floats where it sits', () => {
  const vp = { width: 1600, height: 950 };
  assert.deepEqual(
    defaultFloatRect({ left: 800, top: 60, width: 600, height: 700 }, vp, 300, 160),
    { left: 800, top: 60, width: 600, height: 700 },
  );
});

test('sanitizeFloating: bad entries dropped, sizes floored', () => {
  assert.deepEqual(sanitizeFloating(null), {});
  assert.deepEqual(sanitizeFloating({ bogus: { left: 0, top: 0, width: 1, height: 1 } }), {});
  assert.deepEqual(
    sanitizeFloating({
      notebook: { left: 10, top: 20, width: 50, height: 40 },
      ai: { left: 0, top: 0, width: 'x', height: 300 },
      files: { left: 0, top: 0, width: 50, height: 40 },
      nav: { left: 5, top: 5, width: 200, height: 300 },
    }),
    {
      notebook: { left: 10, top: 20, width: 300, height: 160 },
      files: { left: 0, top: 0, width: 200, height: 160 },
      nav: { left: 5, top: 5, width: 200, height: 300 },
    },
  );
});

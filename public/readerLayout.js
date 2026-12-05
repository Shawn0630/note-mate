// Reader layout math — pure, no DOM. Imported by public/app.js and
// unit-tested in tests/readerLayout.test.js.
//
// The reader is a 9-column grid: left activity bar | nav | divider |
// reading | divider | notebook | divider | right-column | right
// activity bar. The bars are permanent chrome (48px, not part of the
// presets, not draggable) — in a pop-out window they hide and their
// tracks collapse to 0. The right column is ONE tabbed column hosting
// both Files and Ask AI (LeetCode-style: chapters left, reading +
// notebook centre, files/AI right). Panes are shown/hidden per layout
// preset (or individually via the Layout menu's Panels checklist);
// widths are per-project, persisted in localStorage, and survive mode
// switches. Reading/notebook share the middle as fractions of their
// combined width (50/50 default); nav and the right column are fixed
// pixel widths. Zoom is a multiplier on the width-fitting PDF scale
// (1 = fit width).
//
// The five pop-out panes (nav / reading / notebook / ai / files) are
// LOGICAL panes, not grid tracks: ai and files are tabs inside the
// right column, and either can float or open in a separate window while
// the other stays docked. See effectivePanels for how a popped-out tab
// affects the right track.
//
// Conventions borrowed from the algorithm visualizer (AV):
// - divider gutter 7px with a 1px visible line (AV Divider), ew-resize;
// - tab-bar line-height 32px, base chrome font 13px (AV dimensions.scss);
// - Layouts menu: preset cards with miniature split diagrams + a Panels
//   checklist, fixed popover anchored to the button;
// - model picker: the server lists the models the key can use, the choice
//   is remembered in localStorage and sent with every AI request.

export const DIVIDER_PX = 7;

/** Fixed width of the two activity bars (LeetCode-style icon strips). */
export const ACTIVITY_BAR_PX = 48;

export const PANE_MIN = {
  nav: 180,
  reading: 300,
  notebook: 300,
  right: 280,
};

export const PANE_MAX = {
  nav: 480,
  right: 560,
};

export const PANE_DEFAULTS = {
  nav: 248,
  readingFr: 0.5,
  notebookFr: 0.5,
  right: 340,
};

/** Minimum floating size per LOGICAL pop-out pane: ai and files float
   on their own, so they keep their own minimums (the right column's
   grid minimum is PANE_MIN.right = 280, the AI tab's). */
export const FLOAT_PANE_MIN = {
  nav: 180,
  reading: 300,
  notebook: 300,
  ai: 280,
  files: 200,
};

/** The four layout presets: which of the four grid panes each one shows.
   Reading is the reading pane alone, full width. The right column is in
   only the AI preset (on its Ask AI tab) — it is hidden by default and
   opened on demand, like the Chapters panel is opened by its own toggle. */
export const LAYOUT_PRESETS = {
  reading: { nav: false, reading: true, notebook: false, right: false },
  navigation: { nav: true, reading: true, notebook: false, right: false },
  notetaking: { nav: false, reading: true, notebook: true, right: false },
  ai: { nav: false, reading: true, notebook: true, right: true },
};

export const LAYOUT_PRESET_NAMES = ['reading', 'navigation', 'notetaking', 'ai'];

/** One-time migration for stored layout-mode names, AV-style (the AV
   migrates its old strip/focus store once on load): 'focus' was renamed
   to 'notetaking' 2026-11-11. Unknown names return null. */
export const LAYOUT_MODE_ALIASES = { focus: 'notetaking' };

export function migrateLayoutModeName(name) {
  const n = String(name ?? '').trim().toLowerCase();
  if (LAYOUT_PRESET_NAMES.includes(n)) return n;
  if (Object.hasOwn(LAYOUT_MODE_ALIASES, n)) return LAYOUT_MODE_ALIASES[n];
  return null;
}

export const PANEL_TITLES = {
  nav: 'Chapters',
  reading: 'Reading pane',
  notebook: 'Working pane',
  ai: 'AI panel',
  files: 'Files panel',
};

/** The five pop-out panes, and each GRID track's column in the
   9-column grid (the placeholder for a pane open in a separate window
   sits there — nav / reading / notebook only; ai and files leave their
   placeholder inside the right column, as the popped tab's body). */
export const POPOUT_PANES = ['nav', 'reading', 'notebook', 'ai', 'files'];

export const PANE_GRID_COLUMN = {
  nav: 2,
  reading: 4,
  notebook: 6,
  right: 8,
};

/** Pop-out modes: floating = in-app floating window (default), window =
   a separate browser window, ask = the ⧉ button asks each time. */
export const POPOUT_MODES = ['floating', 'window', 'ask'];

export function sanitizePopoutMode(raw) {
  const m = String(raw ?? '').trim().toLowerCase();
  return POPOUT_MODES.includes(m) ? m : 'floating';
}

/** The pop-out pane named by a hash route, e.g. `#/project/x?popout=ai`.
   Anything else (missing, unknown pane) is not a pop-out. */
export function parsePopoutPane(hash) {
  const m = String(hash || '').match(/[?&]popout=([a-z]+)/);
  if (!m) return null;
  return POPOUT_PANES.includes(m[1]) ? m[1] : null;
}

/** Panels minus the ones that left the grid: a floating pane (in-app) or
   one open in a separate browser window occupies no grid track, though
   it is still "on" — its toggle and checklist stay checked. The right
   track is special: a window-popped tab leaves a placeholder body in
   the column, so only floating removes a tab — the track collapses
   when BOTH tabs are floating (or the column is off). */
export function effectivePanels(panels, floating, windowPopouts) {
  const p = { nav: false, reading: true, notebook: true, right: false, ...(panels || {}) };
  for (const pane of ['nav', 'reading', 'notebook']) {
    if ((floating && floating[pane]) || (windowPopouts && windowPopouts[pane])) p[pane] = false;
  }
  if ((floating && floating.ai) && (floating && floating.files)) p.right = false;
  return p;
}

// ---------------------------------------------------------------------------
// Floating windows — geometry math (pure). A floating pane keeps its DOM
// node (iframes and editors survive) and is positioned fixed over the
// viewport; the grid just treats it as closed.
// ---------------------------------------------------------------------------

/** Minimum floating size per pane: the grid minimums, with a 160px floor
   on height so a floated pane stays usable. */
export const FLOAT_MIN_HEIGHT = 160;

/** Clamp a floating rect inside the viewport: at least the pane minimum
   wide/tall, never larger than the viewport, and always grabbable — at
   least 120px of width and 40px of the title bar stay on screen. */
export function clampFloatRect(rect, viewport, minW, minH) {
  const vw = Math.max(0, viewport?.width || 0);
  const vh = Math.max(0, viewport?.height || 0);
  const w = Math.min(vw, Math.max(minW, Math.round(rect?.width || 0)));
  const h = Math.min(vh, Math.max(minH, Math.round(rect?.height || 0)));
  const left = Math.min(vw - 120, Math.max(-(w - 120), Math.round(rect?.left ?? 0)));
  const top = Math.min(vh - 40, Math.max(0, Math.round(rect?.top ?? 0)));
  return { left, top, width: w, height: h };
}

/** A pane's first floating rect: where it already sits in the grid,
   clamped into the viewport. */
export function defaultFloatRect(paneRect, viewport, minW, minH) {
  return clampFloatRect(
    {
      left: paneRect?.left ?? 0,
      top: paneRect?.top ?? 0,
      width: paneRect?.width ?? minW,
      height: paneRect?.height ?? minH,
    },
    viewport, minW, minH,
  );
}

/** Sanitize a stored floating-geometry object ({pane: {left, top, width,
   height}}): unknown panes dropped, non-finite values dropped, sizes
   floored at the pane minimums. */
export function sanitizeFloating(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const pane of POPOUT_PANES) {
    const r = raw[pane];
    if (!r || typeof r !== 'object') continue;
    const left = Number(r.left);
    const top = Number(r.top);
    const width = Number(r.width);
    const height = Number(r.height);
    if (![left, top, width, height].every(Number.isFinite)) continue;
    out[pane] = {
      left, top,
      width: Math.max(FLOAT_PANE_MIN[pane], width),
      height: Math.max(FLOAT_MIN_HEIGHT, height),
    };
  }
  return out;
}

/** Default panels for a fresh project: Notetaking (the 50/50 split). */
export function defaultPanels() {
  return { ...LAYOUT_PRESETS.notetaking };
}

/** Panels object → preset name when it matches one exactly, else null. */
export function matchPreset(panels) {
  if (!panels) return null;
  for (const name of LAYOUT_PRESET_NAMES) {
    const preset = LAYOUT_PRESETS[name];
    if (preset.nav === !!panels.nav && preset.reading === !!panels.reading
      && preset.notebook === !!panels.notebook && preset.right === !!panels.right) {
      return name;
    }
  }
  return null;
}

export function clampNavWidth(px) {
  return Math.min(PANE_MAX.nav, Math.max(PANE_MIN.nav, Math.round(px)));
}

export function clampRightWidth(px) {
  return Math.min(PANE_MAX.right, Math.max(PANE_MIN.right, Math.round(px)));
}

/**
 * Split the reading+notebook combined width after a divider drag.
 * `readingPx` is the dragged reading width, `totalPx` the combined width
 * of both panes (constant during the drag). Each side keeps at least its
 * minimum; when the total is too small to honour both, the split is even.
 * Returns fractions summing to 1 (used as fr values, so the split stays
 * proportional when the window resizes).
 */
export function splitReadingNotebook(readingPx, totalPx) {
  const total = Math.max(0, totalPx);
  if (total <= PANE_MIN.reading + PANE_MIN.notebook) {
    return { readingFr: 0.5, notebookFr: 0.5 };
  }
  const reading = Math.min(
    total - PANE_MIN.notebook,
    Math.max(PANE_MIN.reading, readingPx),
  );
  const readingFr = reading / total;
  return { readingFr, notebookFr: 1 - readingFr };
}

/**
 * The reader's 9-column grid template for the given panels + widths.
 * Hidden panes and their adjacent dividers collapse to 0. The right
 * column is the second-to-last track, before the right activity bar.
 * The bars are permanent chrome, so both bar tracks are 48px unless
 * `opts.bars === false` (a pop-out window hides the bars entirely).
 */
export function gridTemplate(panels, widths, opts = {}) {
  const w = { ...PANE_DEFAULTS, ...(widths || {}) };
  const p = { nav: false, reading: true, notebook: true, right: false, ...(panels || {}) };
  const bar = opts.bars === false ? '0px' : `${ACTIVITY_BAR_PX}px`;
  const nav = p.nav ? `${clampNavWidth(w.nav)}px` : '0px';
  const d1 = p.nav && p.reading ? `${DIVIDER_PX}px` : '0px';
  // fr tracks only fill the container when their factors sum to >= 1, so a
  // lone fr pane (Reading, or Navigation) takes 1fr, not its stored split
  // fraction — otherwise it would sit at half width with empty space.
  const readingFr = p.reading && !p.notebook ? 1 : w.readingFr;
  const reading = p.reading ? `minmax(0, ${readingFr}fr)` : '0px';
  const d2 = p.reading && p.notebook ? `${DIVIDER_PX}px` : '0px';
  const notebookFr = p.notebook && !p.reading ? 1 : w.notebookFr;
  const notebook = p.notebook ? `minmax(0, ${notebookFr}fr)` : '0px';
  const d3 = p.notebook && p.right ? `${DIVIDER_PX}px` : '0px';
  const right = p.right ? `${clampRightWidth(w.right)}px` : '0px';
  return `${bar} ${nav} ${d1} ${reading} ${d2} ${notebook} ${d3} ${right} ${bar}`;
}

/** Sanitize a stored widths object (bad values fall back to defaults).
   Old layouts stored separate ai/files widths: they fold into the one
   right-column width (the wider of the two, clamped). */
export function sanitizeWidths(raw) {
  const out = { ...PANE_DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  if (Number.isFinite(raw.nav)) out.nav = clampNavWidth(raw.nav);
  if (Number.isFinite(raw.right)) out.right = clampRightWidth(raw.right);
  else if (Number.isFinite(raw.ai) || Number.isFinite(raw.files)) {
    out.right = clampRightWidth(Math.max(
      Number.isFinite(raw.ai) ? raw.ai : -Infinity,
      Number.isFinite(raw.files) ? raw.files : -Infinity,
    ));
  }
  const rf = Number(raw.readingFr);
  const nf = Number(raw.notebookFr);
  if (Number.isFinite(rf) && Number.isFinite(nf) && rf > 0 && nf > 0) {
    out.readingFr = rf / (rf + nf);
    out.notebookFr = nf / (rf + nf);
  }
  return out;
}

/** Sanitize a stored panels object (unknown keys dropped, defaults kept).
   Old layouts stored separate ai/files flags: the right column is on
   when either was on. */
export function sanitizePanels(raw) {
  if (!raw || typeof raw !== 'object') return defaultPanels();
  return {
    nav: raw.nav === true,
    reading: raw.reading !== false,
    notebook: raw.notebook !== false,
    right: raw.right === true || raw.ai === true || raw.files === true,
  };
}

/** Which tab the right column opens on ('ai' | 'files', default 'ai').
   A stored rightTab wins; an old layout with no rightTab follows its
   panels — Ask AI when the AI panel was on, Files when only Files was. */
export function sanitizeRightTab(raw) {
  if (!raw || typeof raw !== 'object') return 'ai';
  if (raw.rightTab === 'ai' || raw.rightTab === 'files') return raw.rightTab;
  const p = raw.panels || {};
  if (p.ai === true) return 'ai';
  if (p.files === true) return 'files';
  return 'ai';
}

// ---------------------------------------------------------------------------
// Zoom — a multiplier on the width-fitting PDF scale (1 = fit width).
// ---------------------------------------------------------------------------

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 3;
export const ZOOM_STEP = 1.25;

export function clampZoom(z) {
  if (!Number.isFinite(z)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

/** One zoom-in (+) / zoom-out (−) button step. */
export function zoomStep(zoom, dir) {
  const z = clampZoom(zoom);
  return clampZoom(dir >= 0 ? z * ZOOM_STEP : z / ZOOM_STEP);
}

/**
 * Ctrl/Cmd+wheel (and the trackpad pinch, which browsers deliver as wheel
 * events with ctrlKey set): exponential in the wheel delta so a pinch
 * gesture zooms smoothly instead of jumping a fixed step per event.
 */
export function zoomFromWheel(zoom, deltaY) {
  return clampZoom(clampZoom(zoom) * Math.exp(-deltaY * 0.002));
}

/** Safari gesture events: scale is relative to the gesture's start. */
export function zoomFromGesture(startZoom, scale) {
  return clampZoom(clampZoom(startZoom) * scale);
}

export function zoomPercent(zoom) {
  return Math.round(clampZoom(zoom) * 100);
}

/**
 * The width-fitting scale for a PDF page: the container's usable width
 * over the page's width in points, clamped so a very wide pane does not
 * render absurdly large and a narrow one stays legible.
 */
export function fitScale(availWidth, pageWidthPt) {
  if (!Number.isFinite(availWidth) || !Number.isFinite(pageWidthPt) || pageWidthPt <= 0) return 1;
  return Math.min(2, Math.max(0.5, availWidth / pageWidthPt));
}

// ---------------------------------------------------------------------------
// New-file naming — first free name for a base + extension.
// ---------------------------------------------------------------------------

/** `['note.md'] + ('note', '.md')` → `'note-2.md'`; free → `'note.md'`. */
export function firstFreeName(existingNames, base, ext) {
  const taken = new Set((existingNames || []).map((n) => String(n)));
  const cleanBase = String(base || 'untitled').trim() || 'untitled';
  if (!taken.has(`${cleanBase}${ext}`)) return `${cleanBase}${ext}`;
  for (let i = 2; i < 1000; i += 1) {
    const name = `${cleanBase}-${i}${ext}`;
    if (!taken.has(name)) return name;
  }
  return `${cleanBase}-${Date.now()}${ext}`;
}

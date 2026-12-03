/* Notebook position: which cell the reader was on, per notebook.
   Pure functions — no DOM — so they are unit-testable in node.
   The store is one localStorage entry per project slug:
     { positions: { [notebookKey]: { id?, index, fingerprint? } } }
   - notebookKey is the existing stable key (project slug + notebook
     path; see notebookKey() in app.js): `note:…`, `lab:…`, `section:…`.
     Each notebook remembers its own last-viewed cell, so switching
     tabs returns to THAT notebook's own cell, and a refresh or reopen
     restores it.
   - A stored position names a cell three ways, in priority order:
     `id` — the cell's stable nbformat id, when the notebook carries
     one (imported notebooks usually do; cells created in this app do
     not, and the file round-trips ids untouched on save).
     `index` — the cell's position when stored (always present).
     `fingerprint` — the first 40 chars of the cell source, for finding
     the same cell after cells above it were added or deleted.
   - Resolve order: id match → same source near the old index →
     clamped old index. A corrupt entry never blocks opening. */
export const NOTEBOOK_POSITION_KEY_PREFIX = 'nm-notebook-position:';
export const NOTEBOOK_POSITION_FINGERPRINT_CHARS = 40;

export function notebookPositionKey(slug) {
  return `${NOTEBOOK_POSITION_KEY_PREFIX}${slug}`;
}

export function emptyNotebookPositionStore() {
  return { positions: {} };
}

function cleanNotebookKey(key) {
  const s = String(key ?? '').trim();
  return s && !/\s/.test(s) ? s : null;
}

function cleanCellIndex(index) {
  const n = Number(index);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function cleanCellId(id) {
  const s = String(id ?? '').trim();
  return s && !/\s/.test(s) ? s : null;
}

function cleanFingerprint(fp) {
  const s = String(fp ?? '');
  return s ? s : null;
}

/* Parse a stored value (JSON string, or an already-parsed object) into a
   sanitized store. Anything malformed, wrong-typed or out of shape falls
   back to the empty store — a corrupt entry must never block opening. */
export function parseNotebookPositionStore(raw) {
  const empty = emptyNotebookPositionStore();
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return empty;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return empty;
  const positions = {};
  const rawPositions = obj.positions;
  if (rawPositions && typeof rawPositions === 'object' && !Array.isArray(rawPositions)) {
    for (const [key, pos] of Object.entries(rawPositions)) {
      const cleanKey = cleanNotebookKey(key);
      if (!cleanKey || !pos || typeof pos !== 'object' || Array.isArray(pos)) continue;
      const index = cleanCellIndex(pos.index);
      if (index == null) continue;
      const entry = { index };
      const id = cleanCellId(pos.id);
      if (id) entry.id = id;
      const fingerprint = cleanFingerprint(pos.fingerprint);
      if (fingerprint) entry.fingerprint = fingerprint;
      positions[cleanKey] = entry;
    }
  }
  return { positions };
}

/* The first 40 chars of a cell's source — enough to recognise the same
   cell after edits above it, cheap to store. Empty source has no
   fingerprint (every empty cell would match every other). */
export function notebookCellFingerprint(source) {
  const s = String(source ?? '');
  return s ? s.slice(0, NOTEBOOK_POSITION_FINGERPRINT_CHARS) : '';
}

/* Record a view: the notebook's last-viewed cell. Returns a NEW store;
   the input is untouched. A record without a valid index (or key) leaves
   the store unchanged. */
export function recordNotebookPosition(store, { key, cell } = {}) {
  const base = parseNotebookPositionStore(store);
  const cleanKey = cleanNotebookKey(key);
  const index = cell ? cleanCellIndex(cell.index) : null;
  if (!cleanKey || index == null) return base;
  const entry = { index };
  const id = cell ? cleanCellId(cell.id) : null;
  if (id) entry.id = id;
  const fingerprint = cell ? cleanFingerprint(cell.fingerprint) : null;
  if (fingerprint) entry.fingerprint = fingerprint;
  return { ...base, positions: { ...base.positions, [cleanKey]: entry } };
}

/* The stored position for a notebook, or null when nothing is stored. */
export function notebookPositionFor(store, key) {
  const base = parseNotebookPositionStore(store);
  const cleanKey = cleanNotebookKey(key);
  if (!cleanKey) return null;
  const pos = base.positions[cleanKey];
  return pos != null ? pos : null;
}

/* The cell index to restore for a notebook given the cells actually
   loaded — or null when nothing is stored (start at the top, as today).
   `cells` are { id?, fingerprint? } in notebook order.
   1. The stored id still exists → that cell, wherever it moved to.
   2. Else the same source near the old index (cells added/deleted
      above it shift it by a few) — nearest match within 10 cells.
   3. Else the old index clamped into range — the notebook shrank, or
      the cell was deleted and nothing like it survives nearby. */
export function resolveNotebookPosition(store, key, cells) {
  const list = Array.isArray(cells) ? cells : [];
  if (!list.length) return null;
  const stored = notebookPositionFor(store, key);
  if (!stored) return null;
  if (stored.id) {
    const byId = list.findIndex((c) => c && c.id === stored.id);
    if (byId >= 0) return byId;
  }
  if (stored.fingerprint) {
    // Nearest first (distance 0 = the same slot), outward to ±10.
    for (let d = 0; d <= 10; d++) {
      for (const idx of [stored.index + d, stored.index - d]) {
        if (idx < 0 || idx >= list.length || (d === 0 && idx !== stored.index)) continue;
        if (list[idx] && list[idx].fingerprint === stored.fingerprint) return idx;
      }
    }
  }
  return Math.max(0, Math.min(stored.index, list.length - 1));
}

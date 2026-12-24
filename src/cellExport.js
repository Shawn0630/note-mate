// Export notebook cells to Markdown — DETERMINISTIC, no LLM.
//
// The user picks code cells in an ipynb notebook (checkbox per cell), or
// exports the whole notebook; the export renders markdown: a `### Cell N`
// heading per code cell, the source as a fenced code block, then every
// output in the order it appears in cell.outputs — stdout/stderr blocks,
// execute_result / display_data text/plain blocks, error tracebacks (ANSI
// codes stripped), and plot images as relative `![...](assets/...)` links.
// Plot PNGs are saved as FILES under notes/assets/ (never base64 blobs in
// the note), named `<notebook>-cell-<n>-<hash8>.png` where hash8 is the
// first 8 hex chars of the SHA-256 of the PNG bytes — re-exporting
// unchanged content reuses the same file instead of duplicating it.
//
// The export is a proposal: the client shows a preview with [Insert into
// note] (appends under the current chapter's ## heading in notes.md, via
// the existing notes PUT path) and [Download .md]. Nothing is inserted
// into his notes until he presses Insert. Pure functions here; the route
// in server.js does the file writes. Unit-tested in tests/cellExport.test.js.
import crypto from 'node:crypto';

export const MAX_EXPORT_CELLS = 200;

// Whole-notebook export has NO cell cap: real notebooks run past 200
// cells, and the request-body limit already bounds the payload. The cap
// above only guards the selected-cells path (a preview/insert flow).

/** Strip ANSI escape sequences (coloured tracebacks) from text. */
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

/** nbformat multiline text: a string, or an array of lines. */
function outputText(value) {
  return Array.isArray(value) ? value.join('') : String(value ?? '');
}

/** Language for the fenced code block, from notebook metadata or request. */
export function fenceLanguage(notebook, fallback = 'python') {
  const lang = notebook?.metadata?.language_info?.name
    || notebook?.metadata?.kernelspec?.language
    || fallback;
  return String(lang).toLowerCase();
}

export function cellSource(cell) {
  return Array.isArray(cell?.source) ? cell.source.join('') : String(cell?.source ?? '');
}

/** SHA-256 hex of PNG bytes (base64 input). */
export function pngHash(base64) {
  return crypto.createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
}

/** Asset file name for a plot from cell `index` of `notebookBase`. */
export function assetFileName(notebookBase, index, hash) {
  const safe = String(notebookBase ?? 'notebook')
    .replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return `${safe || 'notebook'}-cell-${index + 1}-${String(hash).slice(0, 8)}.png`;
}

/** Pull image/png outputs (base64) out of a cell, in order. */
export function cellImages(cell) {
  const out = [];
  for (const o of cell?.outputs ?? []) {
    const data = o?.data?.['image/png'];
    if (!data) continue;
    out.push(typeof data === 'string' ? data : String(data));
  }
  return out;
}

/** Stream outputs of a cell: {stdout, stderr} as plain text. */
export function cellStreams(cell) {
  let stdout = '';
  let stderr = '';
  for (const o of cell?.outputs ?? []) {
    if (o?.output_type !== 'stream') continue;
    const text = Array.isArray(o.text) ? o.text.join('') : String(o.text ?? '');
    if (o.name === 'stderr') stderr += text;
    else stdout += text;
  }
  return { stdout, stderr };
}

/**
 * Render selected code cells as markdown.
 * @param {{notebook: object, name?: string, indices: number[]}} input —
 *   `name` is the notebook file name (asset names derive from it);
 *   indices are 0-based notebook cell indexes; only code cells are
 *   exported (others are skipped).
 * @returns {{markdown: string, images: {cellIndex: number, base64: string, fileName: string}[]}}
 *   `images` lists every plot in order, with the asset file name the route
 *   should write it to (content-hash deduped). The markdown references the
 *   files as `assets/<fileName>` — relative to notes/notes.md.
 */
/** Render one code cell as markdown: a `### Cell N` heading, the source
 * as a fenced block, then every output in cell.outputs order — stream
 * blocks (consecutive same-name streams merged; stderr labelled),
 * execute_result / display_data text/plain blocks, error tracebacks
 * (ANSI stripped, labelled), and plot images as relative
 * `![...](assets/...)` links. A display_data/execute_result carrying an
 * image/png renders the image only: its text/plain sibling is the
 * "<Figure size ...>" placeholder, not content. Returns {text, images}. */
export function renderCodeCellMarkdown({ cell, idx, lang, base }) {
  const images = [];
  const parts = [`### Cell ${idx + 1}`, '', `\`\`\`${lang}`, cellSource(cell).trimEnd(), '```'];
  const outputs = Array.isArray(cell?.outputs) ? cell.outputs : [];
  let streamName = null;
  let streamText = '';
  const flushStream = () => {
    if (streamName !== null && streamText.trim()) {
      if (streamName === 'stderr') parts.push('', '**stderr:**');
      parts.push('', '```', streamText.trimEnd(), '```');
    }
    streamName = null;
    streamText = '';
  };
  for (const o of outputs) {
    if (o?.output_type === 'stream') {
      const name = o.name === 'stderr' ? 'stderr' : 'stdout';
      if (streamName !== null && streamName !== name) flushStream();
      streamName = name;
      streamText += outputText(o.text);
      continue;
    }
    flushStream();
    if (o?.output_type === 'execute_result' || o?.output_type === 'display_data') {
      const png = o.data?.['image/png'];
      if (png) {
        const base64 = typeof png === 'string' ? png : String(png);
        const fileName = assetFileName(base, idx, pngHash(base64));
        images.push({ cellIndex: idx, base64, fileName });
        parts.push('', `![Cell ${idx + 1} plot](assets/${fileName})`);
      } else {
        const text = outputText(o.data?.['text/plain']);
        if (text.trim()) parts.push('', '```', text.trimEnd(), '```');
      }
    } else if (o?.output_type === 'error') {
      const traceback = stripAnsi(outputText(o.traceback)).trimEnd();
      const headline = [o.ename, o.evalue].filter(Boolean).join(': ');
      const body = traceback || headline;
      if (body.trim()) parts.push('', '**error:**', '', '```', body, '```');
    }
    // Unknown output types are skipped, never invented.
  }
  flushStream();
  return { text: parts.join('\n'), images };
}

export function cellsToMarkdown({ notebook, name, indices }) {
  if (!notebook || !Array.isArray(notebook.cells)) {
    const err = new Error('notebook must be a parsed notebook object with a cells array');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(indices) || indices.length === 0) {
    const err = new Error('select at least one cell to export');
    err.status = 400;
    throw err;
  }
  if (indices.length > MAX_EXPORT_CELLS) {
    const err = new Error(`at most ${MAX_EXPORT_CELLS} cells per export`);
    err.status = 400;
    throw err;
  }
  const lang = fenceLanguage(notebook);
  const base = String(name || notebook?.metadata?.exportName || 'notebook').replace(/\.ipynb$/i, '');
  const blocks = [];
  const images = [];
  for (const idx of indices) {
    const cell = notebook.cells[idx];
    if (!cell) {
      const err = new Error(`no cell at index ${idx}`);
      err.status = 400;
      throw err;
    }
    if (cell.cell_type !== 'code') continue; // markdown/raw cells are skipped
    const { text, images: cellImagesOut } = renderCodeCellMarkdown({ cell, idx, lang, base });
    images.push(...cellImagesOut);
    blocks.push(text);
  }
  if (!blocks.length) {
    const err = new Error('no code cells among the selected cells');
    err.status = 400;
    throw err;
  }
  return { markdown: blocks.join('\n\n'), images };
}

/**
 * Convert a WHOLE notebook to markdown, cells in order — the project
 * export's and the whole-notebook export's rendering (cellsToMarkdown
 * only covers selected code cells). Markdown cells go in verbatim; code
 * cells render like the cell export (all outputs included); raw cells go
 * in verbatim. A `# <title>` heading leads. An empty notebook yields just
 * the heading. Returns {markdown, images} with the same assets/...
 * references as cellsToMarkdown.
 */
export function notebookToMarkdown({ notebook, name }) {
  if (!notebook || !Array.isArray(notebook.cells)) {
    const err = new Error('notebook must be a parsed notebook object with a cells array');
    err.status = 400;
    throw err;
  }
  // No cell cap here (see MAX_EXPORT_CELLS): whole notebooks exceed it.
  const lang = fenceLanguage(notebook);
  const base = String(name || notebook?.metadata?.exportName || 'notebook').replace(/\.ipynb$/i, '');
  const title = base || 'notebook';
  const blocks = [`# ${title}`];
  const images = [];
  notebook.cells.forEach((cell, idx) => {
    if (cell?.cell_type === 'markdown') {
      const src = cellSource(cell).trim();
      if (src) blocks.push(src);
    } else if (cell?.cell_type === 'code') {
      const { text, images: cellImagesOut } = renderCodeCellMarkdown({ cell, idx, lang, base });
      images.push(...cellImagesOut);
      blocks.push(text);
    } else if (cell?.cell_type === 'raw') {
      const src = cellSource(cell).trim();
      if (src) blocks.push(src);
    }
    // Unknown cell types are skipped, never invented.
  });
  return { markdown: `${blocks.join('\n\n')}\n`, images };
}

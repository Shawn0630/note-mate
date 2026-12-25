/* Note Mate frontend — vanilla JS, hash routing.
   API contract: see README / backend src/server.js.
   - GET    /api/projects
   - POST   /api/projects            (multipart title+file, or JSON {title, kind, url})
   - GET    /api/projects/:slug
   - GET    /api/projects/:slug/file
   - GET    /api/projects/:slug/materials
   - GET    /api/projects/:slug/materials/:id/file
   - GET    /api/projects/:slug/labs
   - GET    /api/projects/:slug/labs/:chapter/:name
   - PUT    /api/projects/:slug/labs/:chapter/:name   {content}
   - POST   /api/import/ai/propose   (multipart file + optional title)
   - POST   /api/import/ai/apply     (multipart file + proposal JSON + title)
   - GET    /api/projects/:slug/notes
   - GET    /api/projects/:slug/notes/:name
   - PUT    /api/projects/:slug/notes/:name   {content}
   - POST   /api/projects/:slug/cover         {dataUrl}
   - POST   /api/projects/:slug/chapter-map   {mapping}
   - POST   /api/projects/:slug/ai-note       {chapter?, prompt, includeNote?, history?}
                                              → {markdown, chapter, contextChars}
   - POST   /api/projects/:slug/export-cells  {notebook, name, cells:[indexes]}
                                              → {markdown, images, cells}
   - POST   /api/projects/:slug/export-notebook {notebook, name, format}
                                              → attachment: .ipynb, .md, or
                                              .zip (<base>.md + assets/)
                                              when the markdown has plots
   - GET    /api/projects/:slug/assets/:file  exported plot PNG (notes/assets/)
   - POST   /api/projects/:slug/assets        {dataUrl} → {fileName, path}
                                              pasted screenshot (notes/assets/)
   - POST   /api/execute                      {language, code}
   - POST   /api/execute                      {language, cells:[{source}]}
                                              → {results:[{stdout, stderr, exitCode, images, skipped}]}
                                              (run-all: one shared session; java unsupported)
                                              Python runs in a persistent per-notebook
                                              session (ad-hoc Runs keep context); Run all
                                              above sends {restart:true} to rebuild it first.
   - POST   /api/execute/interrupt            {notebook:{slug,path}, force?}
                                              → {interrupted, force, running}
                                              (Stop: SIGINT; force kills the session)
*/
import * as pdfjsLib from './vendor/pdfjs/pdf.mjs';
import {
  clampNavWidth, clampRightWidth, splitReadingNotebook, gridTemplate,
  sanitizeWidths, sanitizePanels, sanitizeRightTab, matchPreset, defaultPanels,
  migrateLayoutModeName, LAYOUT_PRESET_NAMES,
  clampZoom, zoomStep, zoomFromWheel, zoomFromGesture, zoomPercent,
  fitScale, firstFreeName, PANE_DEFAULTS, LAYOUT_PRESETS,
  PANEL_TITLES, POPOUT_PANES, PANE_GRID_COLUMN, FLOAT_PANE_MIN, FLOAT_MIN_HEIGHT,
  sanitizePopoutMode, parsePopoutPane, effectivePanels,
  clampFloatRect, defaultFloatRect, sanitizeFloating,
} from './readerLayout.js';
import { MD_QUICK_ACTIONS, mdQuickSnippet } from './mdQuickActions.js';
import {
  recordImpression, recentImpressions, relativeTimeLabel, impressionLabel,
} from './recentImpressions.js';
import {
  emptyReadingPosition, parseReadingPosition, recordReadingPosition,
  storedPageOrDefault, recordVideoPosition, videoPositionFor,
} from './readingPosition.js';
import {
  emptyNotebookPositionStore, parseNotebookPositionStore,
  recordNotebookPosition, resolveNotebookPosition,
  notebookCellFingerprint,
} from './notebookPosition.js';
import {
  ensureYoutubeApi, createVideoPlayer, youtubeEmbedUrlWithStart,
  YT_PLAYER_STATES, VIDEO_POSITION_SAVE_MS,
} from './youtubePlayer.js';
import { formatVideoSeconds } from './videoTime.js';
import {
  imageMarkdownRef, appendImageEdit, embedAssetsInMarkdown,
} from './pasteImage.js';
import {
  resolveScreenshotTarget, pageCanvasSelector, pageHolderSelector,
  normalizeSelectionRect, isClickSelection, cropRegionToCanvas,
} from './screenshotCapture.js';
import {
  AI_CODE_CONTEXT_CHARS, targetCellLabel, targetCellFingerprint,
  formatNotebookCellsForCodeAi,
} from './aiCodeContext.js';
import {
  pushUndoEntry, popUndoEntry,
  editUndoEntry, addUndoEntry, deleteUndoEntry,
  replaceUndoEntry, appendUndoEntry, createEditBaselines,
} from './nbUndo.js';
import {
  openTabsKey, restoreWorkTabs, serializeWorkTabs,
} from './openTabs.js';
import {
  hasTabbedPaneForKind, defaultLeftTab, resolveVideoId,
} from './readingTabs.js';
import {
  initSync, chooseSyncFolder, reconnectSyncFolder, forgetSyncFolder,
  syncNow, markSyncDirty, renderSyncStatus, loadSyncLog,
} from './dataSync.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.mjs';

const view = document.getElementById('view');
const RUNNABLE_LANGS = ['python', 'java', 'javascript'];
// Display name per runnable language — shown in the + menu and the
// create dialog. The file format (.ipynb, language-agnostic Jupyter)
// is never shown as a language tag.
const LANG_DISPLAY = { python: 'IPython', java: 'Java', javascript: 'JavaScript' };

/* ---------------- helpers ---------------- */

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  let data = null;
  const text = await res.text();
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) {
    const msg = (data && data.error) || (data && data.message) || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  // Browser sync: a successful write dirties the sync, so the next
  // debounced upload carries it to the sync folder (dataSync.js). The
  // sync engine itself uses raw fetch, never api(), so this cannot loop.
  if ((opts.method || 'GET').toUpperCase() !== 'GET') {
    try { markSyncDirty(); } catch { /* sync state must never fail a request */ }
  }
  return data;
}

const apiGet = (path) => api(path);
const apiJson = (path, method, body) => api(path, {
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/* Shared chapter <-> note-heading matching rule.
   This is a verbatim port of normalizeHeading in src/util.js — the keys must
   match the backend's chapterMap exactly (e.g. {"introduction": 0}).
   normalize: lowercase, strip leading "Chapter N:" / "Appendix A -" /
   numbering like "1.2 ", strip trailing dots, strip punctuation, collapse spaces.
   Match exact, then startsWith/contains. */
function normalizeHeading(text) {
  let s = String(text ?? '').toLowerCase().trim();
  // Leading "chapter 1:", "appendix a -", "part 2." etc.
  s = s.replace(/^(chapter|appendix|part)\s+[a-z0-9]+(?:\.[0-9]+)?\s*[:.\-–—]?\s*/u, '');
  // Leading numbering: "1.2 ", "1.2.3 - ", "1: ", "21 "
  s = s.replace(/^\d+(?:\.\d+)*\s*[:.\-–—]?\s+/u, '');
  // Trailing dots (e.g. contents-page leaders)
  s = s.replace(/[.]+$/u, '');
  // Strip punctuation to spaces, collapse whitespace.
  s = s.replace(/[^\p{L}\p{N}\s]/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function matchHeading(chapterTitle, headings) {
  const cn = normalizeHeading(chapterTitle);
  if (!cn) return null;
  const exact = headings.find((h) => h.norm === cn);
  if (exact) return exact;
  const starts = headings.find((h) => h.norm.startsWith(cn) || cn.startsWith(h.norm));
  if (starts) return starts;
  const contains = headings.find((h) => h.norm.includes(cn) || cn.includes(h.norm));
  return contains || null;
}

/* Extract ## / ### headings from markdown text.
   Returns [{text, norm, line}] where line is the 0-based source line. */
function headingsFromMarkdown(text) {
  const out = [];
  String(text || '').split('\n').forEach((line, i) => {
    const m = line.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/);
    if (m) out.push({ text: m[2].trim(), norm: normalizeHeading(m[2]), line: i, level: m[1].length });
  });
  return out;
}

/* ## headings only — the chapterMap index space. ### sub-headings (e.g. an
   AI note's "### Attention in one line") sit inside a ## section and must
   never shift the chapter indexes: the seeded map counts ## headings
   (0–20 for 21 chapters), and a ### inserted mid-file used to push every
   later chapter one early in notebook follow. Headings without a recorded
   level count as ##. */
function h2Headings(headings) {
  return (headings || []).filter((h) => (h.level ?? 2) === 2);
}

/* Headings from an ipynb notebook object (markdown cells only). */
function headingsFromNotebook(nb) {
  const out = [];
  if (!nb || !Array.isArray(nb.cells)) return out;
  nb.cells.forEach((cell, ci) => {
    if (cell.cell_type !== 'markdown') return;
    const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '');
    headingsFromMarkdown(src).forEach((h) => out.push({ ...h, cellIndex: ci }));
  });
  return out;
}

function kindLabel(kind) {
  const k = String(kind || '').toLowerCase();
  if (k === 'pdf') return 'PDF';
  if (k === 'video') return 'Video';
  if (k === 'slides') return 'Slides';
  if (k === 'ppt') return 'PPT';
  if (k === 'link') return 'Link';
  return kind ? String(kind).toUpperCase() : 'File';
}

function kindFromExtension(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (ext === 'pdf') return 'pdf';
  // Word reads as a PDF project: the file route converts it lazily.
  if (ext === 'docx' || ext === 'doc') return 'pdf';
  if (['mp4', 'webm', 'mov', 'mkv', 'm4v'].includes(ext)) return 'video';
  if (['ppt', 'pptx', 'key'].includes(ext)) return 'ppt';
  return null;
}

function kindFromUrl(url) {
  const u = String(url || '').toLowerCase();
  if (/youtu\.?be/.test(u)) return 'video';
  if (u.includes('docs.google.com/presentation')) return 'slides';
  if (u.includes('.pdf')) return 'pdf';
  if (/\.(ppt|pptx)(\?|$)/.test(u)) return 'ppt';
  return null;
}

function youtubeEmbedUrl(url) {
  const u = String(url || '');
  let m = u.match(/[?&]v=([\w-]{6,})/) || u.match(/youtu\.be\/([\w-]{6,})/)
    || u.match(/\/embed\/([\w-]{6,})/) || u.match(/\/shorts\/([\w-]{6,})/)
    || u.match(/\/live\/([\w-]{6,})/);
  return m ? `https://www.youtube.com/embed/${m[1]}` : null;
}

function slidesEmbedUrl(url) {
  const u = String(url || '');
  const m = u.match(/\/presentation\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return `https://docs.google.com/presentation/d/${m[1]}/embed?start=false&loop=false`;
  return u;
}

function coverUrl(project) {
  // Backend stores the cover as cover.png; served from the cover endpoint.
  return `/api/projects/${encodeURIComponent(project.slug)}/cover`;
}

function noteCountOf(project) {
  if (Array.isArray(project.noteFiles)) return project.noteFiles.length;
  if (typeof project.noteFiles === 'number') return project.noteFiles;
  return 0;
}

/* ---------------- app state ---------------- */

const state = {
  projects: [],
  // reader session state
  project: null,
  notes: [],            // [{name, kind}]
  activeNoteName: null,
  activeNoteKind: null, // 'md' | 'ipynb'
  activeNoteContent: '', // raw text content of active note
  activeNotebook: null,  // parsed nbformat object when active note is ipynb
  execCounter: 0,     // per-notebook execution counter (execution_count)
  // The right pane is the WORKING side: a markdown note opens in its editor
  // there (the rendered preview lives in the LEFT pane's Preview tab).
  editorFocused: false,
  headings: [],         // headings of the active note
  outline: [],          // [{title, page, depth}] for PDFs
  chapterMap: {},       // normalized outline title -> note heading index (user override)
  // "Edit links" mode for the Chapters panel: off by default the panel is
  // just clean chapter rows; on, each row gets its "Link to a note heading…"
  // dropdown (the manual chapterMap override). Session-only, defaults off.
  editChapterLinks: false,
  activeChapter: null,  // normalized chapter title currently active
  pdfDoc: null,
  pdfPages: [],         // [{num, top}] measured offsets in the pdf container
  pdfContainer: null,
  // Reader layout (AV-style, 2026-11-11): four grid panes — chapters nav,
  // reading, working (notebook), right column — in a 9-column grid with
  // draggable dividers between them, plus a 48px activity bar at each
  // far edge (Chapters left; Files + AI tabs right). `panels` is which
  // grid panes are visible; `rightTab` is which tab the right column
  // shows ('ai' | 'files', default 'ai'). `layoutMode` is the matching
  // preset name ('reading' | 'navigation' | 'notetaking' | 'ai') or 'custom'
  // when the Panels checklist diverges from every preset. Widths persist
  // per project in localStorage (see loadReaderLayout / saveReaderLayout);
  // the reading/notebook split is fractions of their combined width.
  layoutMode: 'notetaking',
  panels: { nav: false, reading: true, notebook: true, right: false },
  rightTab: 'ai',
  widths: { ...PANE_DEFAULTS },
  // Pop-out panes (v1.4): every pane has a ⧉ button. popoutMode is the
  // remembered form — 'floating' (in-app floating window, default),
  // 'window' (a separate browser window), 'ask' (the ⧉ button asks each
  // time) — global, localStorage `nm-popout-mode-v1`. `floating` is
  // pane → {left, top, width, height} while floating in-app, persisted
  // per project with the layout; `windowPopouts` is pane → Window while
  // open in a separate browser window. `popoutPane` is set only in a
  // window opened by the ?popout= route — that window shows one pane.
  popoutMode: 'floating',
  floating: {},
  windowPopouts: {},
  popoutPane: null,
  floatZ: 100, // z-index counter: the frontmost floating pane wins
  windowPopoutTimer: null, // poller for popups closed by hand
  // Zoom is a multiplier on the width-fitting PDF scale (1 = fit width),
  // per source, per session (not persisted). 'slides' is the Google Slides
  // iframe zoom (a visual scale — see applySlidesZoom).
  zoom: { pdf: 1, deck: 1, slides: 1 },
  // PDF annotations (highlight + note pin): all of the project's
  // annotations, every source; rendered as an overlay on the pdf.js pages
  // (see renderAnnotOverlays). Stored in annotations.json, separate from
  // notes.md. annotTool null = no tool; the Google Slides iframe cannot
  // be annotated (out of scope).
  annotations: [],
  annotTool: null,       // null | 'highlight' | 'note' | 'erase'
  annotColor: 'yellow',  // current highlight / pin color
  selectedAnnotationId: null, // pin whose editor popover is open
  // Left (reading) pane tabs — PDF projects only. pdf = the book PDF,
  // slides = the current chapter's slide deck, preview = the rendered
  // notes.md preview following the current chapter, video = a YouTube
  // video material (only when the project has one).
  leftTab: 'pdf',       // 'pdf' | 'slides' | 'preview' | 'video'
  // The deck PDF shown in the Slides tab lives in its own container so
  // each tab keeps its scroll position (the book PDF is never unloaded).
  deckDoc: null,
  deckPages: [],        // [{num, top}] measured offsets in the deck container
  deckContainer: null,
  deckMaterialId: null, // material id of the deck currently shown
  deckChapter: null, // normalized chapter the current deck was chosen for (see loadDeckPdf)
  notesMdContent: null, // cached notes.md text for the left Preview tab
  notesMdEditing: false, // true while notes.md is open as an editable tab (Manage → Edit)
  // Multi-source reader (v1.1): materials[] from GET .../materials.
  // activeSourceId null = the project's main (Book) source. It mirrors the
  // left tab (pdf -> null, slides -> the deck id) so the chapter panel's
  // source note and the AI context line keep working.
  materials: [],
  activeSourceId: null,
  // The PDF the PDF tab is showing: 'book' or an extra PDF material id.
  // The book is the default; the picker appears only when the project has
  // extra PDFs (see syncPdfPicker).
  pdfSourceId: 'book',
  // YouTube videos (kind 'video' materials) in the Video tab. One YT
  // player per session, reused across videos via loadVideoById; the
  // per-video position lives in the reading-position store (see
  // public/readingPosition.js videoPositions). videoHasPlayed guards the
  // save: a video opened at its stored position but never played must
  // not have that position overwritten with 0.
  videoMaterialId: null, // material id of the video currently shown
  videoPlayer: null,     // youtubePlayer controller, or null before load
  videoPlayerVideoId: null, // YouTube id the player is showing
  videoSaveTimer: null,  // interval id while a video plays (5s saves)
  videoHasPlayed: false, // this video has actually played in this session
  videoLoadPromise: null, // {materialId, promise} while a video loads
  // Recent impressions: pages/slides looked at in the last 5 minutes,
  // session-only. The Page anchor quick action offers them in a dropdown.
  recentImpressions: [],
  // Reading position: where he was, per project AND per source — the book
  // remembers its own page, each extra PDF its own page, each deck its own
  // slide (see public/readingPosition.js). Durable in localStorage, so a
  // refresh or reopen returns to the same page/slide. restoringPosition
  // guards the save while a restore scroll is in flight (a fresh load
  // starts at the top — saving that would clobber the stored position).
  readingPosition: emptyReadingPosition(),
  restoringPosition: false,
  // Sources whose position this session has actually established — by a
  // restore, a jump, or a real scroll of the container. A fresh load
  // leaves every source but the active one at the top, and the save must
  // not overwrite those sources' stored pages with the untouched top
  // until the reader really moves in them. Session-only, never stored.
  positionEstablished: new Set(),
  // Notebook position: which cell he was on, per notebook (see
  // public/notebookPosition.js). Same spirit as the reading position —
  // per-browser viewing state in localStorage, never in the .ipynb
  // files. restoringNbPosition is not needed: the restore scroll records
  // the restored cell itself, and the debounced save is tied to its
  // notebook key (see scheduleNbPositionSave).
  notebookPositions: emptyNotebookPositionStore(),
  // Notebook keys whose cell position this session has established — by
  // a restore or a real scroll of #notebook-body. A fresh open leaves
  // the notebook at the top, and the save must not overwrite its stored
  // cell with that untouched top until he really moves in it.
  // Session-only, never stored.
  notebookPositionEstablished: new Set(),
  // Labs (v1.1): chapters from GET .../labs; labTabs are labs opened as
  // notebook tabs. activeTabKind 'note' | 'lab' decides the save endpoint.
  // The Labs index lives behind the tab-bar + menu (no visible section).
  labs: [],
  labTabs: [],          // [{chapter, name}]
  activeTabKind: 'note',
  activeLab: null,      // {chapter, name} when a lab tab is active
  labsOpenChapters: {}, // chapter -> true when its group is expanded in the + menu (shared with the Files directory)
  // Repo files (imported course repos under repo-files/, from GET
  // .../repo-files): the tree in the Files directory, so he can see the
  // project's data/ files and copy the exact relative path to write in
  // code. Session-only; expanded dirs keyed by `repo/path`.
  repoFiles: [],         // [{name, children}]
  repoFilesTruncated: false,
  repoFilesOpen: {},     // `repo/path` -> true when expanded
  // Sections (Manage page): user-addable groups of static notebooks from
  // project.json `sections[]`. The Labs section is one section among
  // others. Section notebooks open as tabs like labs: activeTabKind
  // 'note' | 'lab' | 'section' decides the save endpoint.
  sections: [],         // [{id, name, notebooks: [{name, path, chapter?, language?}]}]
  sectionTabs: [],      // [{sectionId, name}]
  activeSection: null,  // {sectionId, name, path} when a section tab is active
  // Open tabs: owned notes currently on the tab bar. Hiding a tab only
  // removes its name here — the file stays on disk and re-opens from
  // the Files panel. Persisted per project (see openTabs.js).
  openNotes: new Set(),
  saveTimer: null,
  // Left Preview tab: the note being previewed. Null = not picked yet —
  // defaults to the active markdown note, else the master notes.md.
  // Once the user picks from the picker, the selection is manual.
  previewNoteName: null,
  // On-demand AI notes + cell export: one AI thread per notebook, kept in
  // memory for the session (resets on reload — same v1 limit as Finance
  // Mate's Refine panel). Export selection is per notebook too.
  aiTab: 'note',        // 'note' (Note AI) | 'code' (Code AI) | 'markdown' (Markdown AI)
  aiThreads: {},        // notebookKey -> {messages: [{role, content, markdown, applied}]}
  aiCodeThreads: {},    // notebookKey -> {messages: [{role, content, code, explanation, examples, applied}]}
  aiMdThreads: {},      // notebookKey -> {messages: [{role, content, markdown, applied}]}
  nbUndoStacks: {},     // notebookKey -> undo stack (LIFO, cap 20, session-only)
  exportSelection: new Set(), // notebook cell indexes selected for export
  exportSelectionFor: null,   // notebook key the selection belongs to
  // AI model picker (AV-style): the server lists the models the key can
  // use (GET /api/llm/models); the choice persists in localStorage and is
  // sent with every ai-note / ai-code request.
  aiModels: [],         // [{name}] from the server, or [] when unconfigured
  aiModel: '',          // selected model id ('' = configured default)
  aiModelsLoaded: false,
  // Scroll-spy suppression while a programmatic chapter-click scroll is in
  // flight: the smooth scroll fires scroll events the whole way down, and
  // without this the spy would overwrite the clicked chapter with the first
  // subsection sharing its page (every chapter's first subsection starts on
  // the same page as the chapter). Armed in setActiveChapter when it scrolls
  // the PDF; released by onPdfScroll on arrival, or by the timestamp.
  suppressSpyUntil: 0, // ms epoch — ignore the spy while Date.now() < this
  suppressSpyPage: null, // target page of the in-flight click scroll
  suppressSpyTop: null,  // target scrollTop of the in-flight click scroll
};

function resetReaderState() {
  if (state.pdfDoc) { try { state.pdfDoc.destroy(); } catch { /* ignore */ } }
  if (state.deckDoc) { try { state.deckDoc.destroy(); } catch { /* ignore */ } }
  if (state.videoSaveTimer) { window.clearInterval(state.videoSaveTimer); state.videoSaveTimer = null; }
  if (state.videoPlayer) { try { state.videoPlayer.destroy(); } catch { /* ignore */ } }
  state.videoPlayer = null;
  state.videoPlayerVideoId = null;
  state.videoMaterialId = null;
  state.videoHasPlayed = false;
  state.videoLoadPromise = null;
  state.project = null;
  state.notes = [];
  state.activeNoteName = null;
  state.activeNoteKind = null;
  state.activeNoteContent = '';
  state.activeNotebook = null;
  state.headings = [];
  state.outline = [];
  state.chapterMap = {};
  state.activeChapter = null;
  state.pdfDoc = null;
  state.pdfPages = [];
  state.pdfContainer = null;
  state.suppressSpyUntil = 0;
  state.suppressSpyPage = null;
  state.suppressSpyTop = null;
  state.layoutMode = 'notetaking';
  state.panels = { nav: false, reading: true, notebook: true, right: false };
  state.rightTab = 'ai';
  state.widths = { ...PANE_DEFAULTS };
  state.zoom = { pdf: 1, deck: 1, slides: 1 };
  state.annotations = [];
  state.annotTool = null;
  state.annotColor = 'yellow';
  state.selectedAnnotationId = null;
  state.previewNoteName = null;
  state.leftTab = 'pdf';
  state.deckDoc = null;
  state.deckPages = [];
  state.deckContainer = null;
  state.deckMaterialId = null;
  state.deckChapter = null;
  state.notesMdContent = null;
  state.notesMdEditing = false;
  state.materials = [];
  state.activeSourceId = null;
  state.pdfSourceId = 'book';
  state.recentImpressions = [];
  state.readingPosition = emptyReadingPosition();
  state.restoringPosition = false;
  state.positionEstablished = new Set();
  state.notebookPositions = emptyNotebookPositionStore();
  state.notebookPositionEstablished = new Set();
  state.labs = [];
  state.labTabs = [];
  state.activeTabKind = 'note';
  state.activeLab = null;
  state.labsOpenChapters = {};
  state.repoFiles = [];
  state.repoFilesTruncated = false;
  state.repoFilesOpen = {};
  state.sections = [];
  state.sectionTabs = [];
  state.activeSection = null;
  state.openNotes = new Set();
  state.coverGenerated = false;
  state.editorFocused = false;
  state.aiTab = 'note';
  state.aiThreads = {};
  state.aiCodeThreads = {};
  state.aiMdThreads = {};
  state.aiModels = [];
  state.aiModel = '';
  try { state.aiModel = window.localStorage.getItem(AI_MODEL_KEY) || ''; } catch { /* ignore */ }
  state.aiModelsLoaded = false;
  state.exportSelection = new Set();
  state.exportSelectionFor = null;
  if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
  // Pop-out state belongs to the project being left: close its separate
  // windows (best effort — a window the user already closed is gone),
  // drop its floating geometry, and forget this window's pop-out role.
  stopWindowPopoutWatch();
  for (const pane of Object.keys(state.windowPopouts || {})) {
    try { state.windowPopouts[pane]?.close(); } catch { /* already gone */ }
  }
  state.windowPopouts = {};
  state.floating = {};
  state.popoutPane = null;
  document.body.classList.remove('reader-open'); // edge-to-edge only while a reader is open
  document.body.classList.remove('popout-window');
}

/* ---------------- routing ---------------- */

function route() {
  const hash = location.hash || '#/';
  if (hash === '#/admin' || hash.startsWith('#/admin')) {
    renderAdminPage();
    return;
  }
  const mm = hash.match(/^#\/manage\/([^/?#]+)/);
  if (mm) {
    renderManagePage(decodeURIComponent(mm[1]));
    return;
  }
  const m = hash.match(/^#\/project\/([^/?#]+)/);
  if (m) {
    openProject(decodeURIComponent(m[1]));
  } else {
    renderHome();
  }
}

window.addEventListener('hashchange', route);

/* ---------------- admin page (#/admin) ---------------- */

// Admin: the AI call log (AV admin.html model) + full-data Export /
// Import + browser iCloud sync (FM's browser-sync pattern). The log is
// local-only and never part of a data export; import never destroys
// data — a slug collision keeps the existing project and is reported.
let adminCallsOffset = 0;
let adminCallsLimit = 20;
let adminTab = 'calls'; // 'calls' | 'data' | 'settings' — in-memory only, default AI calls.
let adminPackagesJobTimer = null; // polling timer for an install/remove job

function adminCallFeatureLabel(feature) {
  return { 'ai-note': 'Note AI', 'ai-code': 'Code AI', 'ai-markdown': 'Markdown AI', 'ai-import': 'AI import', 'ai-material': 'Fill with AI' }[feature] || feature;
}

function adminCallDetailHtml(c) {
  const rows = [];
  if (c.prompt != null) rows.push(`<div class="admin-detail-label">Prompt sent</div><pre class="admin-detail-pre">${esc(c.prompt)}</pre>`);
  if (c.rawResponse != null) rows.push(`<div class="admin-detail-label">Raw response</div><pre class="admin-detail-pre">${esc(c.rawResponse)}</pre>`);
  if (c.error) rows.push(`<div class="admin-detail-label">Error</div><pre class="admin-detail-pre">${esc(c.error)}</pre>`);
  if (!rows.length) rows.push('<div class="manage-status">No prompt or response recorded.</div>');
  return rows.join('');
}

async function loadAdminCalls() {
  const host = $('#admin-calls', view);
  if (!host) return;
  host.innerHTML = '<p class="manage-status">Loading…</p>';
  let data;
  try {
    data = await apiGet(`/api/admin/ai-calls?limit=${adminCallsLimit}&offset=${adminCallsOffset}`);
  } catch (err) {
    host.innerHTML = `<p class="manage-status error">Could not load AI calls: ${esc(err.message)}</p>`;
    return;
  }
  const calls = Array.isArray(data.calls) ? data.calls : [];
  const total = data.total || 0;
  const pageEl = $('#admin-calls-page', view);
  if (pageEl) {
    pageEl.textContent = total
      ? `${adminCallsOffset + 1}–${Math.min(adminCallsOffset + adminCallsLimit, total)} of ${total}`
      : '0 calls';
  }
  const prev = $('#admin-calls-prev', view);
  const next = $('#admin-calls-next', view);
  if (prev) prev.disabled = adminCallsOffset <= 0;
  if (next) next.disabled = adminCallsOffset + adminCallsLimit >= total;
  if (!calls.length) {
    host.innerHTML = '<p class="manage-status">No AI calls yet.</p>';
    return;
  }
  host.innerHTML = `<table class="admin-table"><thead><tr><th>Time</th><th>Status</th><th>Feature</th><th>Model</th><th>Instruction</th><th>Duration</th></tr></thead><tbody>${
    calls.map((c, i) => `<tr class="admin-call-row" data-i="${i}">
      <td style="white-space:nowrap">${esc(new Date(c.ts).toLocaleString('en-CA'))}</td>
      <td>${c.status === 'ok' ? 'OK' : c.status === 'error' ? 'Failed' : 'Not configured'}</td>
      <td>${esc(adminCallFeatureLabel(c.feature))}</td>
      <td>${esc(c.model || '—')}</td>
      <td>${esc(c.instruction || '')}</td>
      <td style="white-space:nowrap">${c.durationMs == null ? '—' : `${c.durationMs} ms`}</td>
    </tr>
    <tr class="admin-call-detail" data-i="${i}" hidden><td colspan="6">${adminCallDetailHtml(c)}</td></tr>`).join('')
  }</tbody></table>`;
  $$('.admin-call-row', host).forEach((row) => {
    row.addEventListener('click', () => {
      const d = host.querySelector(`.admin-call-detail[data-i="${row.dataset.i}"]`);
      if (d) d.hidden = !d.hidden;
    });
  });
}

async function loadPyrightStatus() {
  const host = $('#admin-pyright-status', view);
  if (!host) return;
  try {
    const s = await apiGet('/api/admin/pyright-status');
    const bits = [];
    if (s.version) bits.push(`Pyright ${s.version}`);
    bits.push(
      s.state === 'running' ? 'server running'
      : s.state === 'starting' ? 'server starting'
      : s.state === 'failed' ? 'server failed to start'
      : 'server not started yet (starts on the first Pyright completion)',
    );
    if (s.lastError) bits.push(`last error: ${s.lastError}`);
    if (s.fallbackCount) bits.push(`fell back to Jedi ${s.fallbackCount} time${s.fallbackCount === 1 ? '' : 's'}`);
    host.textContent = bits.join(' — ');
  } catch (err) {
    host.textContent = `Could not load Pyright status: ${err.message}`;
  }
}

async function loadAdminSettings() {
  try {
    const s = await apiGet('/api/admin/settings');
    const engine = s.completionEngine || 'jedi';
    $$('input[name="admin-completion-engine"]', view).forEach((r) => { r.checked = r.value === engine; });
  } catch (err) {
    const st = $('#admin-completion-status', view);
    if (st) st.textContent = `Could not load settings: ${err.message}`;
  }
  loadPyrightStatus();
  loadAdminPackages();
}

async function loadAdminPackages() {
  const host = $('#admin-packages', view);
  if (!host) return;
  host.innerHTML = '<p class="manage-status">Loading…</p>';
  let data;
  try {
    data = await apiGet('/api/admin/packages');
  } catch (err) {
    host.innerHTML = `<p class="manage-status error">Could not load packages: ${esc(err.message)}</p>`;
    return;
  }
  const pyEl = $('#admin-packages-python', view);
  if (pyEl) pyEl.textContent = data.python || 'python3';
  const pkgs = Array.isArray(data.packages) ? data.packages : [];
  if (!pkgs.length) { host.innerHTML = '<p class="manage-status">No packages installed.</p>'; return; }
  host.innerHTML = `<table class="admin-table"><thead><tr><th>Package</th><th>Version</th><th>Recorded</th><th></th></tr></thead><tbody>${pkgs.map((p) => `<tr>
      <td>${esc(p.name)}</td><td>${esc(p.version || '—')}</td>
      <td>${p.recorded ? 'Yes — survives rebuilds' : 'No'}</td>
      <td><button type="button" class="mini-btn" data-remove-pkg="${esc(p.name)}">Remove</button></td>
    </tr>`).join('')}</tbody></table>`;
  $$('[data-remove-pkg]', host).forEach((btn) => {
    btn.addEventListener('click', () => startPackageJob('remove', btn.dataset.removePkg));
  });
}

async function startPackageJob(kind, specifier) {
  const statusEl = $('#admin-packages-status', view);
  const label = kind === 'install' ? `Install ${specifier}` : `Remove ${specifier}`;
  if (statusEl) statusEl.textContent = `${label} — starting…`;
  let jobId;
  try {
    const res = await apiJson(`/api/admin/packages/${kind}`, 'POST', kind === 'install' ? { specifier } : { package: specifier });
    jobId = res.jobId;
  } catch (err) {
    if (statusEl) statusEl.textContent = `${label} failed: ${err.message}`;
    return;
  }
  if (adminPackagesJobTimer) clearInterval(adminPackagesJobTimer);
  adminPackagesJobTimer = setInterval(async () => {
    let job;
    try {
      job = await apiGet(`/api/admin/packages/jobs/${jobId}`);
    } catch (err) {
      if (statusEl) statusEl.textContent = `Could not check job: ${err.message}`;
      clearInterval(adminPackagesJobTimer); adminPackagesJobTimer = null;
      return;
    }
    if (statusEl) statusEl.textContent = job.detail || `${label} — ${job.status}…`;
    if (job.status === 'done' || job.status === 'failed') {
      clearInterval(adminPackagesJobTimer); adminPackagesJobTimer = null;
      if (statusEl) statusEl.textContent = job.status === 'done' ? (job.detail || `${label} done.`) : `${label} failed: ${job.error || 'unknown error'}`;
      loadAdminPackages();
    }
  }, 1000);
}

async function renderAdminPage() {
  resetReaderState();
  view.innerHTML = `
  <div class="manage-page admin-page">
    <div class="manage-head">
      <a class="back-link" href="#/">‹ Shelf</a>
      <h1>Admin</h1>
    </div>
    <div class="admin-tabs" role="tablist">
      <button type="button" class="admin-tab${adminTab === 'calls' ? ' active' : ''}" id="admin-tab-calls-btn" role="tab" aria-selected="${adminTab === 'calls'}">AI calls</button>
      <button type="button" class="admin-tab${adminTab === 'data' ? ' active' : ''}" id="admin-tab-data-btn" role="tab" aria-selected="${adminTab === 'data'}">Data</button>
      <button type="button" class="admin-tab${adminTab === 'settings' ? ' active' : ''}" id="admin-tab-settings-btn" role="tab" aria-selected="${adminTab === 'settings'}">Settings</button>
    </div>
    <div class="admin-card">
    <div class="manage-section admin-panel" id="admin-panel-calls" role="tabpanel"${adminTab === 'calls' ? '' : ' hidden'}>
      <div class="manage-actions">
        <button class="mini-btn" id="admin-calls-reload">Reload</button>
        <button class="mini-btn" id="admin-models-btn">List models my key can use</button>
        <span class="manage-status" id="admin-models-status"></span>
      </div>
      <div id="admin-models"></div>
      <div id="admin-calls"><p class="manage-status">Loading…</p></div>
      <div class="admin-pager">
        <button class="mini-btn" id="admin-calls-prev">← Newer</button>
        <span class="manage-status" id="admin-calls-page"></span>
        <button class="mini-btn" id="admin-calls-next">Older →</button>
        <label class="admin-per-page">per page
          <select id="admin-calls-size">
            <option value="10">10</option>
            <option value="20" selected>20</option>
            <option value="50">50</option>
          </select>
        </label>
      </div>
    </div>
    <div class="manage-section admin-panel" id="admin-panel-data" role="tabpanel"${adminTab === 'data' ? '' : ' hidden'}>
      <div class="manage-actions">
        <button class="primary" id="admin-export-btn">Export all data</button>
        <span class="manage-status" id="admin-data-status"></span>
      </div>
      <div class="manage-actions">
        <input type="file" id="admin-import-file" class="admin-file-input" accept=".zip">
        <button type="button" class="mini-btn" id="admin-import-pick">Choose file</button>
        <span class="manage-status admin-import-name" id="admin-import-name">No file chosen</span>
        <button type="button" class="primary" id="admin-import-btn" disabled>Import</button>
      </div>
      <div id="admin-import-result"></div>
      <div class="admin-subhead">Sync</div>
      <div id="sync-unsupported" class="manage-status hidden">This browser has no folder picker (Chrome / Edge only). Use Export / Import above.</div>
      <div id="sync-panel">
        <div class="manage-actions">
          <button class="mini-btn" id="sync-choose-btn">Choose folder</button>
          <button class="mini-btn" id="sync-now-btn">Sync now</button>
          <button class="mini-btn hidden" id="sync-reconnect-btn">Reconnect</button>
          <button class="mini-btn" id="sync-forget-btn">Forget</button>
        </div>
        <div class="manage-status" id="sync-status">Not connected.</div>
      </div>
      <div id="sync-log"><p class="manage-status">Loading…</p></div>
    </div>
    <div class="manage-section admin-panel" id="admin-panel-settings" role="tabpanel"${adminTab === 'settings' ? '' : ' hidden'}>
      <div class="admin-subhead">Code completion</div>
      <p class="manage-status">Python completion in notebook cells. Jedi is the static-analysis default; Pyright is the type-aware engine — it can complete a variable through a unary minus (<code>loss = -probs…</code> → <code>loss.</code>), which Jedi cannot. The choice takes effect immediately, no restart.</p>
      <div class="manage-actions" role="radiogroup" aria-label="Python completion engine">
        <label class="admin-radio"><input type="radio" name="admin-completion-engine" value="jedi"> Jedi</label>
        <label class="admin-radio"><input type="radio" name="admin-completion-engine" value="pyright"> Pyright</label>
        <span class="manage-status" id="admin-completion-status"></span>
      </div>
      <div class="manage-status" id="admin-pyright-status"></div>
      <div class="admin-subhead">Python packages</div>
      <p class="manage-status">The container's one Python environment (<span id="admin-packages-python">python3</span>). Installs made here are recorded, so they survive rebuilds — a plain pip install does not. No conda, no per-project environments.</p>
      <div class="manage-actions">
        <input type="text" id="admin-packages-install-input" placeholder="package, e.g. requests or requests==2.32.0" aria-label="Package to install">
        <button class="primary" id="admin-packages-install-btn">Install</button>
        <span class="manage-status" id="admin-packages-status"></span>
      </div>
      <div id="admin-packages"><p class="manage-status">Loading…</p></div>
    </div>
    </div>
  </div>`;
  const setAdminTab = (tab) => {
    adminTab = tab;
    for (const t of ['calls', 'data', 'settings']) {
      $(`#admin-tab-${t}-btn`, view).classList.toggle('active', tab === t);
      $(`#admin-tab-${t}-btn`, view).setAttribute('aria-selected', String(tab === t));
      $(`#admin-panel-${t}`, view).hidden = tab !== t;
    }
    if (tab === 'settings') loadAdminSettings();
  };
  $('#admin-tab-calls-btn', view).addEventListener('click', () => setAdminTab('calls'));
  $('#admin-tab-data-btn', view).addEventListener('click', () => setAdminTab('data'));
  $('#admin-tab-settings-btn', view).addEventListener('click', () => setAdminTab('settings'));
  $$('input[name="admin-completion-engine"]', view).forEach((r) => {
    r.addEventListener('change', async () => {
      const statusEl = $('#admin-completion-status', view);
      if (statusEl) statusEl.textContent = 'Saving…';
      try {
        const saved = await apiJson('/api/admin/settings', 'POST', { completionEngine: r.value });
        if (statusEl) statusEl.textContent = `Saved — Python completion now uses ${saved.completionEngine === 'pyright' ? 'Pyright' : 'Jedi'}.`;
      } catch (err) {
        if (statusEl) statusEl.textContent = `Could not save: ${err.message}`;
        loadAdminSettings(); // restore the radio to the saved value
      }
      loadPyrightStatus();
    });
  });
  $('#admin-packages-install-btn', view).addEventListener('click', () => {
    const input = $('#admin-packages-install-input', view);
    const spec = input.value.trim();
    if (!spec) {
      const st = $('#admin-packages-status', view);
      if (st) st.textContent = 'Enter a package name, e.g. requests.';
      return;
    }
    startPackageJob('install', spec);
  });
  $('#admin-packages-install-input', view).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('#admin-packages-install-btn', view).click(); }
  });
  $('#admin-calls-reload', view).addEventListener('click', () => { loadAdminCalls(); });
  $('#admin-calls-prev', view).addEventListener('click', () => {
    adminCallsOffset = Math.max(0, adminCallsOffset - adminCallsLimit);
    loadAdminCalls();
  });
  $('#admin-calls-next', view).addEventListener('click', () => {
    adminCallsOffset += adminCallsLimit;
    loadAdminCalls();
  });
  $('#admin-calls-size', view).addEventListener('change', (e) => {
    adminCallsLimit = Number(e.target.value) || 20;
    adminCallsOffset = 0;
    loadAdminCalls();
  });
  $('#admin-models-btn', view).addEventListener('click', async () => {
    const statusEl = $('#admin-models-status', view);
    const host = $('#admin-models', view);
    if (statusEl) statusEl.textContent = 'Loading…';
    try {
      const data = await apiGet('/api/llm/models');
      const models = Array.isArray(data.models) ? data.models : [];
      // `configured` is a boolean on this endpoint; the configured
      // model's name is `model` (same trap as the AI panel picker).
      const configured = data.model || null;
      if (statusEl) statusEl.textContent = configured ? `Configured: ${configured}` : 'No model configured.';
      if (host) {
        host.innerHTML = models.length
          ? `<div class="admin-models-list">${models.map((m) => `<span class="admin-model-chip">${esc(m)}</span>`).join('')}</div>`
          : '<p class="manage-status">No models returned.</p>';
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = `Could not list models: ${err.message}`;
    }
  });
  $('#admin-export-btn', view).addEventListener('click', async () => {
    const statusEl = $('#admin-data-status', view);
    if (statusEl) statusEl.textContent = 'Preparing export…';
    try {
      const res = await fetch('/api/admin/data/export');
      if (!res.ok) {
        let msg = `Export failed (${res.status})`;
        try { const data = await res.json(); if (data && data.error) msg = data.error; } catch { /* keep default */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      downloadBlob(blob, `note-mate-export-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.zip`, 'application/zip');
      if (statusEl) statusEl.textContent = 'Export downloaded.';
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message;
    }
  });
  const importFile = $('#admin-import-file', view);
  const importBtn = $('#admin-import-btn', view);
  const importName = $('#admin-import-name', view);
  $('#admin-import-pick', view).addEventListener('click', () => importFile.click());
  importFile.addEventListener('change', () => {
    importBtn.disabled = !importFile.files.length;
    if (importName) importName.textContent = importFile.files.length ? importFile.files[0].name : 'No file chosen';
  });
  importBtn.addEventListener('click', async () => {
    const file = importFile.files[0];
    if (!file) return;
    if (!window.confirm('Import adds the projects in this archive that are missing here. Projects that already exist are kept and skipped. Continue?')) return;
    const statusEl = $('#admin-data-status', view);
    const resultEl = $('#admin-import-result', view);
    if (statusEl) statusEl.textContent = 'Importing…';
    const form = new FormData();
    form.append('file', file);
    try {
      const summary = await api('/api/admin/data/import', { method: 'POST', body: form });
      if (statusEl) statusEl.textContent = '';
      const imported = (summary.imported || []).map((s) => esc(s)).join(', ');
      const skipped = (summary.skipped || []).map((s) => `${esc(s.slug)} (${esc(s.reason)})`).join(', ');
      if (resultEl) {
        resultEl.innerHTML = `<div class="manage-status">
          Imported ${summary.files || 0} files, ${summary.imported ? summary.imported.length : 0} project(s)${imported ? `: ${imported}` : ''}.
          ${skipped ? ` Skipped: ${skipped}.` : ''}</div>`;
      }
      importFile.value = '';
      importBtn.disabled = true;
      if (importName) importName.textContent = 'No file chosen';
    } catch (err) {
      if (statusEl) statusEl.textContent = `Import failed: ${err.message}`;
    }
  });
  $('#sync-choose-btn', view).addEventListener('click', chooseSyncFolder);
  $('#sync-now-btn', view).addEventListener('click', syncNow);
  $('#sync-reconnect-btn', view).addEventListener('click', reconnectSyncFolder);
  $('#sync-forget-btn', view).addEventListener('click', forgetSyncFolder);
  loadAdminCalls();
  renderSyncStatus();
  loadSyncLog();
  if (adminTab === 'settings') loadAdminSettings();
}

// A refresh mid-scroll (or mid-flight after a chapter click) should keep
// the last position the reader was actually on — flush the current
// position before the page goes away. Synchronous localStorage write.
window.addEventListener('beforeunload', () => {
  try { saveReadingPosition(); } catch { /* ignore */ }
  try { saveVideoPosition(); } catch { /* ignore */ }
  try { saveNotebookPositionNow(); } catch { /* ignore */ }
});

/* Zoom shortcuts (bound once): Cmd/Ctrl + +/- zooms the reading pane's
   document, Cmd/Ctrl + 0 fits it to the pane width. Skipped while typing
   in an input/textarea, and on the Preview tab (nothing to zoom there).
   The pinch gesture is handled separately on the scroll containers
   (ctrl+wheel / Safari gesture events — see mountPdfViewer). */
document.addEventListener('keydown', (e) => {
  if (!document.body.classList.contains('reader-open')) return;
  // Escape closes the pin editor, then clears the active annotation tool.
  // (In a text field it only closes the editor — clearing the tool from a
  // text field would be surprising.)
  if (e.key === 'Escape') {
    if (state.selectedAnnotationId) { closeAnnotEditor(); return; }
    if (state.annotTool) {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      setAnnotTool(null);
    }
    return;
  }
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  const key = activeZoomKey();
  if (!key) return;
  if (e.key === '=' || e.key === '+') { e.preventDefault(); setZoom(key, zoomStep(state.zoom[key], 1), { immediate: true }); }
  else if (e.key === '-') { e.preventDefault(); setZoom(key, zoomStep(state.zoom[key], -1), { immediate: true }); }
  else if (e.key === '0') { e.preventDefault(); setZoom(key, 1, { immediate: true }); }
});

function showError(message, detail) {
  view.innerHTML = `
    <div class="view-error">
      <h2>Something went wrong</h2>
      <p>${esc(message)}</p>
      ${detail ? `<p>${esc(detail)}</p>` : ''}
      <p><a href="#/">Back to the shelf</a></p>
    </div>`;
}

/* ---------------- home: bookshelf ---------------- */

async function renderHome() {
  resetReaderState();
  view.innerHTML = `
    <div class="shelf-head">
      <div>
        <h1>My Shelf</h1>
        <p>Your reading projects — open one to read and take notes side by side.</p>
      </div>
      <button class="primary" id="add-project-btn">+ Add project</button>
    </div>
    <div id="shelf"><p>Loading your shelf…</p></div>`;

  $('#add-project-btn', view).addEventListener('click', openAddProjectModal);

  try {
    const projects = await apiGet('/api/projects');
    state.projects = Array.isArray(projects) ? projects : [];
  } catch (err) {
    $('#shelf', view).innerHTML = `
      <div class="view-error">
        <h2>Could not load your shelf</h2>
        <p>${esc(err.message)}</p>
        <p>Is the Note Mate server running? Try reloading the page.</p>
      </div>`;
    return;
  }

  const shelf = $('#shelf', view);
  if (state.projects.length === 0) {
    shelf.innerHTML = `
      <div class="empty-state">
        <h2>Your shelf is empty</h2>
        <p>Add your first project — name it, then add the book or slides from its Management page.</p>
        <button class="primary" id="empty-add-btn">+ Add your first project</button>
      </div>`;
    $('#empty-add-btn', shelf).addEventListener('click', openAddProjectModal);
    return;
  }

  // Shelf rows of 5 books, each row sitting on a wood board.
  const ROW = 5;
  let html = '';
  for (let i = 0; i < state.projects.length; i += ROW) {
    const row = state.projects.slice(i, i + ROW);
    html += `<div class="shelf-row">${row.map(bookCardHtml).join('')}`;
    if (i === 0) {
      html += `
        <button class="book-card add-card" id="add-card-btn" type="button">
          <span class="add-plus">+</span>
          <span class="add-label">Add project</span>
        </button>`;
    }
    html += `</div>`;
  }
  shelf.innerHTML = html;

  $$('.book-card[data-slug]', shelf).forEach((card) => {
    card.addEventListener('click', () => {
      location.hash = `#/project/${encodeURIComponent(card.dataset.slug)}`;
    });
  });
  $$('.book-manage', shelf).forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      location.hash = `#/manage/${encodeURIComponent(btn.dataset.slug)}`;
    });
  });
  const addCard = $('#add-card-btn', shelf);
  if (addCard) addCard.addEventListener('click', openAddProjectModal);

  // Cover images: try the cover endpoint, then a static cover.png path,
  // then fall back to the title-letter tile.
  $$('.book-cover img', shelf).forEach((img) => {
    img.addEventListener('error', () => {
      if (!img.dataset.triedStatic) {
        img.dataset.triedStatic = '1';
        img.src = `/projects/${encodeURIComponent(img.dataset.slug)}/cover.png`;
      } else {
        const wrap = img.closest('.book-cover');
        if (wrap) {
          wrap.innerHTML = `<div class="book-cover-fallback">${esc(img.dataset.letter || '?')}</div>`;
        }
      }
    }, { once: false });
  });
}

function bookCardHtml(project) {
  const letter = String(project.title || '?').trim().charAt(0).toUpperCase() || '?';
  const cover = project.cover
    ? `<img src="${esc(coverUrl(project))}" alt="" data-slug="${esc(project.slug)}" data-letter="${esc(letter)}" loading="lazy">`
    : `<div class="book-cover-fallback">${esc(letter)}</div>`;
  return `
    <article class="book-card" data-slug="${esc(project.slug)}" tabindex="0" role="link"
             aria-label="${esc(project.title || 'Untitled project')}">
      <div class="book-cover">${cover}</div>
      <div class="book-body">
        <h3 class="book-title">${esc(project.title || 'Untitled')}</h3>
        <p class="book-author">${esc(project.author || '')}</p>
        <div class="book-meta">
          <span class="badge">${esc(kindLabel(project.kind))}</span>
          <span>${noteCountOf(project)} note${noteCountOf(project) === 1 ? '' : 's'}</span>
        </div>
        <div class="book-actions">
          <button type="button" class="book-manage" data-slug="${esc(project.slug)}">Manage</button>
        </div>
      </div>
    </article>`;
}

/* ---------------- project management page ---------------- */

/* Per-project Management page (#/manage/<slug>): the project's properties,
   grouped — Source (one-shot, no delete), Materials / Sections / section
   notebooks (deletable with the same two-click arm as the Files
   directory), and owned notes + notebooks (deletable the same way).
   notes.md is listed with no delete but an Edit action that opens it as
   an editable tab in the reader. The page also adds the main source (a
   name-only project has none yet) and exports the project as a Markdown
   ZIP for Obsidian-like apps. */

let manageSlug = null; // slug of the manage page currently shown, or null
// Two-click delete arm for the Manage page (same 2s disarm as the Files
// directory): the armed key names the row — 'note:<name>',
// 'material:<id>', 'section:<id>', 'section-notebook:<sectionId>:<name>'
// — and the action runs on the confirming click.
let armedManageDelete = null;
let armedManageDeleteTimer = 0;
let armedManageDeleteAction = null;

function setManageStatus(message, kind) {
  const el = $('#manage-status', view);
  if (!el) return;
  el.textContent = message || '';
  el.className = `manage-status${kind === 'error' ? ' error' : ''}`;
}

async function renderManagePage(slug) {
  resetReaderState();
  manageSlug = slug;
  if (armedManageDeleteTimer) { window.clearTimeout(armedManageDeleteTimer); armedManageDelete = null; armedManageDeleteAction = null; }
  view.innerHTML = `<div class="view-error"><p>Loading project…</p></div>`;
  let project;
  try {
    project = await apiGet(`/api/projects/${encodeURIComponent(slug)}`);
  } catch (err) {
    showError('Could not open this project.', err.message);
    return;
  }
  state.project = project;
  try {
    const notes = await apiGet(`/api/projects/${encodeURIComponent(slug)}/notes`);
    state.notes = Array.isArray(notes) ? notes : [];
  } catch { state.notes = []; }
  try {
    const materials = await apiGet(`/api/projects/${encodeURIComponent(slug)}/materials`);
    state.materials = Array.isArray(materials) ? materials : [];
  } catch { state.materials = []; }
  // Sections come from project.json (GET /projects/:slug above) — the
  // Manage page never scans notes/labs/ itself; the Labs section is one
  // section in that list. Tolerate old projects without sections[].
  state.sections = Array.isArray(project.sections)
    ? project.sections.filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string'
      && Array.isArray(s.notebooks))
    : [];
  renderManageDom();
}

function manageHintEl(text) {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = text;
  return p;
}

/* "Open" link for a Source/Materials row: opens the reader on that source
   this once (one-shot via pendingOpenSource, consumed in openProject).
   sourceId is 'book' or a material id; null means plain navigation — the
   reader opens on its default source. */
function manageOpenLink(slug, sourceId) {
  const a = document.createElement('a');
  a.className = 'manage-link';
  a.href = `#/project/${encodeURIComponent(slug)}`;
  a.textContent = 'Open';
  a.title = 'Open in the reader';
  a.addEventListener('click', () => {
    if (sourceId) pendingOpenSource = { slug, sourceId };
  });
  return a;
}

/* The two-click delete control for a Manage row: ✕, then 'Sure?' while
   armed (same 2s disarm as the Files directory). `key` names the row,
   `action` runs on the confirming click. */
function manageDeleteControl(key, action, title) {
  const del = document.createElement('span');
  const armed = armedManageDelete === key;
  del.className = `files-del${armed ? ' armed' : ''}`;
  del.textContent = armed ? 'Sure?' : '✕';
  del.title = armed ? 'Click again to confirm delete' : (title || 'Delete');
  del.addEventListener('click', (e) => { e.stopPropagation(); armManageDelete(key, action); });
  return del;
}

/* notes.md: no delete anywhere, but an Edit action that opens it as an
   editable tab in the reader (one-shot via pendingNotesMdEditSlug). */
function manageMasterRow() {
  const row = document.createElement('div');
  row.className = 'files-row';
  const name = document.createElement('span');
  name.className = 'files-row-name';
  name.textContent = 'notes.md';
  row.appendChild(name);
  const t = document.createElement('span');
  t.className = 'files-tag';
  t.textContent = 'Master';
  row.appendChild(t);
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'manage-edit-btn';
  edit.textContent = 'Edit';
  edit.title = 'Open notes.md as an editable tab in the reader';
  edit.addEventListener('click', () => {
    pendingNotesMdEditSlug = state.project.slug;
    location.hash = `#/project/${encodeURIComponent(state.project.slug)}`;
  });
  row.appendChild(edit);
  return row;
}

/* Dynamic row: name opens the reader, tag names the kind, delete is the
   Files directory's two-click arm (Manage-local state, same 2s disarm). */
function manageDynamicRow(note, tag) {
  const row = document.createElement('div');
  row.className = 'files-row';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'files-row-name';
  btn.textContent = note.name;
  btn.title = 'Open in the reader';
  btn.addEventListener('click', () => {
    location.hash = `#/project/${encodeURIComponent(state.project.slug)}`;
  });
  row.appendChild(btn);
  if (tag) {
    const t = document.createElement('span');
    t.className = 'files-tag';
    t.textContent = tag;
    row.appendChild(t);
  }
  row.appendChild(manageDeleteControl(`note:${note.name}`, () => deleteManageNote(note.name), 'Delete this file'));
  return row;
}

function armManageDelete(key, action) {
  if (armedManageDelete !== key) {
    if (armedManageDeleteTimer) window.clearTimeout(armedManageDeleteTimer);
    armedManageDelete = key;
    armedManageDeleteAction = action;
    armedManageDeleteTimer = window.setTimeout(() => {
      armedManageDelete = null;
      armedManageDeleteAction = null;
      renderManageDom();
    }, 2000);
    renderManageDom();
    return;
  }
  if (armedManageDeleteTimer) window.clearTimeout(armedManageDeleteTimer);
  armedManageDelete = null;
  const run = armedManageDeleteAction;
  armedManageDeleteAction = null;
  if (run) run();
}

async function deleteManageNote(name) {
  await deleteNote(name); // shared cascade into notes.md; reader renders are no-ops here
  const gone = !(state.notes || []).some((n) => n.name === name);
  await renderManagePage(state.project.slug);
  setManageStatus(gone ? `Deleted ${name}.` : `Delete failed for ${name}.`, gone ? '' : 'error');
}

/* A material row: name + kind tag + Open link (as before), plus the
   two-click delete — a file material's file goes with it (server-side).
   The main Source is never a material row, so it can never be deleted
   here. */
function manageMaterialRow(m) {
  const row = document.createElement('div');
  row.className = 'files-row';
  const name = document.createElement('span');
  name.className = 'files-row-name';
  name.textContent = m.label || m.id;
  row.appendChild(name);
  const t = document.createElement('span');
  t.className = 'files-tag';
  t.textContent = kindLabel(m.kind);
  row.appendChild(t);
  // Openable in the reader: a PDF or a slide deck with a file, or a
  // YouTube video (no file — it embeds from its video id). A plain web
  // link opens in a new browser tab instead — the reader has no tab
  // for it. Anything else (a download-only material) gets no Open link.
  const kind = String(m.kind || '').toLowerCase();
  const openable = ((kind === 'pdf' || kind === 'slides') && m.hasFile !== false)
    || kind === 'video';
  if (kind === 'link' && m.url) {
    const a = document.createElement('a');
    a.className = 'manage-link';
    a.href = m.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Open';
    a.title = 'Open link in a new tab';
    row.appendChild(a);
  } else if (openable) {
    row.appendChild(manageOpenLink(state.project.slug, m.id));
  }
  row.appendChild(manageDeleteControl(
    `material:${m.id}`,
    () => deleteManageMaterial(m),
    'Delete this material',
  ));
  return row;
}

async function deleteManageMaterial(m) {
  try {
    await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/materials/${encodeURIComponent(m.id)}`, 'DELETE');
    await renderManagePage(state.project.slug);
    setManageStatus(`Deleted ${m.label || m.id}.`);
  } catch (err) {
    setManageStatus(err.message, 'error');
  }
}

/* ---------- Sections (static notebooks) ---------- */

/* First-free default section name: "Section 1", "Section 2", … — the
   server applies the same rule when the name arrives empty. */
function nextSectionName(sections) {
  const names = new Set((sections || []).map((s) => s.name));
  let n = 1;
  while (names.has(`Section ${n}`)) n += 1;
  return `Section ${n}`;
}

/* A static notebook row in a section: the name opens the notebook as a
   tab (like a lab row in the Files directory), the tag names its
   language; the ✕ deletes the notebook and its file (two-click). */
function manageSectionNotebookRow(section, entry) {
  const row = document.createElement('div');
  row.className = 'files-row';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'files-row-name';
  btn.textContent = labDisplayName(entry.name);
  btn.title = 'Open in the reader';
  btn.addEventListener('click', () => {
    pendingSectionNotebook = { slug: state.project.slug, sectionId: section.id, name: entry.name };
    location.hash = `#/project/${encodeURIComponent(state.project.slug)}`;
  });
  row.appendChild(btn);
  const lang = typeof entry.language === 'string' ? entry.language.toLowerCase() : '';
  const tag = NB_LANG_TAG[lang] || null;
  if (tag) {
    const t = document.createElement('span');
    t.className = 'files-tag';
    t.textContent = tag;
    row.appendChild(t);
  }
  row.appendChild(manageDeleteControl(
    `section-notebook:${section.id}:${entry.name}`,
    () => deleteManageSectionNotebook(section, entry),
    'Delete this notebook',
  ));
  return row;
}

async function deleteManageSectionNotebook(section, entry) {
  try {
    await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/sections/${encodeURIComponent(section.id)}/notebooks/${encodeURIComponent(entry.name)}`, 'DELETE');
    await renderManagePage(state.project.slug);
    setManageStatus(`Deleted ${entry.name} from ${section.name}.`);
  } catch (err) {
    setManageStatus(err.message, 'error');
  }
}

/* One section block: header (name + count), its notebooks — entries with
   a chapter grouped collapsibly (shared expand state with the Files
   directory), the rest flat — then the add-notebook controls. */
function renderManageSection(section) {
  const block = document.createElement('div');
  block.className = 'manage-section-block';
  const head = document.createElement('div');
  head.className = 'files-section';
  head.textContent = section.name;
  const count = document.createElement('span');
  count.className = 'files-count';
  count.textContent = String((section.notebooks || []).length);
  head.appendChild(count);
  // The section itself deletes too (two-click): the entry and its
  // notebook files go; for Labs that includes notes/labs/, so the
  // section never comes back on the next read.
  head.appendChild(manageDeleteControl(
    `section:${section.id}`,
    () => deleteManageSection(section),
    `Delete section ${section.name} and its notebooks`,
  ));
  block.appendChild(head);

  const list = document.createElement('div');
  list.className = 'files-list';
  const entries = section.notebooks || [];
  if (!entries.length) list.appendChild(manageHintEl('No notebooks yet.'));
  const byChapter = new Map();
  const flat = [];
  entries.forEach((e) => {
    if (e.chapter) {
      if (!byChapter.has(e.chapter)) byChapter.set(e.chapter, []);
      byChapter.get(e.chapter).push(e);
    } else flat.push(e);
  });
  [...byChapter.entries()].sort((a, b) => a[0].localeCompare(b[0])).forEach(([chapter, files]) => {
    if (!files.length) return;
    const open = !!state.labsOpenChapters[chapter];
    const headBtn = document.createElement('button');
    headBtn.type = 'button';
    headBtn.className = 'files-group-head';
    const headLabel = document.createElement('span');
    headLabel.textContent = `${open ? '▾' : '▸'} ${chapterDisplayName(chapter)}`;
    const headCount = document.createElement('span');
    headCount.className = 'files-count';
    headCount.textContent = String(files.length);
    headBtn.append(headLabel, headCount);
    headBtn.addEventListener('click', () => {
      state.labsOpenChapters[chapter] = !open;
      renderManageDom();
    });
    list.appendChild(headBtn);
    if (open) files.forEach((f) => list.appendChild(manageSectionNotebookRow(section, f)));
  });
  flat.forEach((f) => list.appendChild(manageSectionNotebookRow(section, f)));
  block.appendChild(list);

  // Add a static notebook — both ways: upload an existing .ipynb file,
  // or create a new notebook in the section (one button per language,
  // same as the reader's + menu).
  const add = document.createElement('div');
  add.className = 'manage-actions';
  const upBtn = document.createElement('button');
  upBtn.type = 'button';
  upBtn.className = 'mini-btn';
  upBtn.textContent = '+ Upload .ipynb';
  upBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.ipynb';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      await manageAddSectionNotebookFile(section, file);
    });
    input.click();
  });
  add.appendChild(upBtn);
  const newLabel = document.createElement('span');
  newLabel.className = 'hint';
  newLabel.textContent = 'New:';
  add.appendChild(newLabel);
  RUNNABLE_LANGS.forEach((lang) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mini-btn';
    b.textContent = LANG_DISPLAY[lang];
    b.title = `Create a new ${LANG_DISPLAY[lang]} notebook in ${section.name}`;
    b.addEventListener('click', () => manageCreateSectionNotebook(section, lang));
    add.appendChild(b);
  });
  block.appendChild(add);
  return block;
}

function renderManageSections(host) {
  const sections = state.sections || [];
  if (!sections.length) {
    host.appendChild(manageHintEl('No sections yet.'));
    return;
  }
  sections.forEach((section) => host.appendChild(renderManageSection(section)));
}

async function deleteManageSection(section) {
  try {
    await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/sections/${encodeURIComponent(section.id)}`, 'DELETE');
    await renderManagePage(state.project.slug);
    setManageStatus(`Deleted section ${section.name}.`);
  } catch (err) {
    setManageStatus(err.message, 'error');
  }
}

async function manageAddSection() {
  const name = window.prompt('New section name:', nextSectionName(state.sections || []));
  if (!name) return;
  const clean = name.trim();
  if (!clean) return;
  try {
    const created = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/sections`,
      'POST', { name: clean });
    await renderManagePage(state.project.slug);
    setManageStatus(`Added section ${created.name}.`);
  } catch (err) {
    setManageStatus(err.message, 'error');
  }
}

async function manageAddSectionNotebookFile(section, file) {
  const form = new FormData();
  form.append('file', file);
  try {
    const created = await api(`/api/projects/${encodeURIComponent(state.project.slug)}/sections/${encodeURIComponent(section.id)}/notebooks`,
      { method: 'POST', body: form });
    await renderManagePage(state.project.slug);
    setManageStatus(`Added ${created?.name || file.name} to ${section.name}.`);
  } catch (err) {
    setManageStatus(err.message, 'error');
  }
}

async function manageCreateSectionNotebook(section, lang) {
  lang = RUNNABLE_LANGS.includes(lang) ? lang : 'python';
  const existing = (section.notebooks || []).map((n) => n.name);
  const name = window.prompt(`New ${LANG_DISPLAY[lang]} notebook name:`,
    firstFreeName(existing, `${lang}-scratch`, '.ipynb'));
  if (!name) return;
  const clean = name.trim().endsWith('.ipynb') ? name.trim() : `${name.trim()}.ipynb`;
  try {
    const created = await apiJson(
      `/api/projects/${encodeURIComponent(state.project.slug)}/sections/${encodeURIComponent(section.id)}/notebooks`,
      'POST', { name: clean, language: lang });
    await renderManagePage(state.project.slug);
    setManageStatus(`Added ${created.name} to ${section.name}.`);
  } catch (err) {
    setManageStatus(err.message, 'error');
  }
}

function renderManageDom() {
  const p = state.project;
  if (!p || manageSlug !== p.slug) return; // navigated away since the call was queued
  const slug = p.slug;
  const hasSource = !!(p.file || p.sourceUrl);
  view.innerHTML = `
    <div class="manage-page">
      <div class="manage-head">
        <a class="back-link" href="#/">‹ Shelf</a>
        <h1>${esc(p.title || 'Untitled')}</h1>
        <span class="manage-status" id="manage-status"></span>
        <button type="button" id="manage-open-reader" class="primary">Open reader</button>
        <button type="button" id="manage-export">Export Markdown</button>
      </div>
      <div class="manage-columns">
        <div class="manage-col">
          <section class="manage-section">
            <h2>Source</h2>
            <div class="files-list" id="manage-source-list"></div>
            <div id="manage-source-add"></div>
          </section>
          <section class="manage-section">
            <h2>Materials</h2>
            <div class="files-list" id="manage-materials-list"></div>
            <div class="manage-actions" id="manage-materials-add"></div>
          </section>
        </div>
        <div class="manage-col">
          <section class="manage-section">
            <h2>Sections</h2>
            <div id="manage-sections-list"></div>
            <div class="manage-actions" id="manage-sections-add"></div>
          </section>
          <section class="manage-section">
            <h2>Notebooks</h2>
            <div class="files-list" id="manage-notebooks-list"></div>
          </section>
          <section class="manage-section">
            <h2>Notes</h2>
            <div class="files-list" id="manage-notes-list"></div>
          </section>
        </div>
      </div>
    </div>`;

  $('#manage-open-reader', view).addEventListener('click', () => {
    location.hash = `#/project/${encodeURIComponent(slug)}`;
  });
  $('#manage-export', view).addEventListener('click', exportProject);

  // --- Source: one row, no delete. A name-only project has none yet —
  // the add controls below replace it.
  const sourceList = $('#manage-source-list', view);
  if (hasSource) {
    const row = document.createElement('div');
    row.className = 'files-row';
    const name = document.createElement('span');
    name.className = 'files-row-name';
    name.textContent = p.file || p.sourceUrl;
    row.appendChild(name);
    const tag = document.createElement('span');
    tag.className = 'files-tag';
    tag.textContent = kindLabel(p.kind);
    row.appendChild(tag);
    // Open the reader on this source: the book PDF for a PDF project
    // ('book'), plain navigation for any other kind — the project kind
    // IS the source there, so the reader opens on it directly.
    row.appendChild(manageOpenLink(slug, String(p.kind || '').toLowerCase() === 'pdf' ? 'book' : null));
    if (p.file) {
      const dl = document.createElement('a');
      dl.className = 'manage-link';
      dl.href = `/api/projects/${encodeURIComponent(slug)}/file`;
      dl.download = '';
      dl.textContent = 'Download';
      row.appendChild(dl);
    }
    sourceList.appendChild(row);
  } else {
    sourceList.appendChild(manageHintEl('No source yet.'));
    renderManageSourceAdd();
  }

  // --- Materials: extra PDFs / decks / videos / links, deletable (a file
  // material's file goes with it); + Add reuses the materials API (same
  // file kinds as the reader's picker ＋ Add).
  const matsList = $('#manage-materials-list', view);
  const mats = state.materials || [];
  if (!mats.length) matsList.appendChild(manageHintEl('No extra materials yet.'));
  mats.forEach((m) => matsList.appendChild(manageMaterialRow(m)));
  const matAdd = $('#manage-materials-add', view);
  const matBtn = document.createElement('button');
  matBtn.type = 'button';
  matBtn.className = 'mini-btn';
  matBtn.textContent = '+ Add material';
  matBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.docx,.doc,.pptx,.ppt';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      await manageAddMaterialFile(file);
    });
    input.click();
  });
  matAdd.appendChild(matBtn);
  const matYtBtn = document.createElement('button');
  matYtBtn.type = 'button';
  matYtBtn.className = 'mini-btn';
  matYtBtn.textContent = '+ Add YouTube';
  matYtBtn.addEventListener('click', () => promptAddYoutube({ manage: true }));
  matAdd.appendChild(matYtBtn);
  const matAiBtn = document.createElement('button');
  matAiBtn.type = 'button';
  matAiBtn.className = 'mini-btn';
  matAiBtn.textContent = '✨ Fill with AI';
  matAiBtn.addEventListener('click', () => openAiMaterialsModal(slug));
  matAdd.appendChild(matAiBtn);
  const matStatus = document.createElement('span');
  matStatus.className = 'hint';
  matStatus.id = 'manage-material-status';
  matAdd.appendChild(matStatus);

  // --- Sections: user-addable groups of static notebooks, deletable
  // with their files (the Labs section deletes notes/labs/ too, so it
  // never comes back). The Labs section is one section among others.
  const sectionsHost = $('#manage-sections-list', view);
  renderManageSections(sectionsHost);
  const sectionsAdd = $('#manage-sections-add', view);
  const addSectionBtn = document.createElement('button');
  addSectionBtn.type = 'button';
  addSectionBtn.className = 'mini-btn';
  addSectionBtn.textContent = '+ Add section';
  addSectionBtn.addEventListener('click', manageAddSection);
  sectionsAdd.appendChild(addSectionBtn);
  const sectionsStatus = document.createElement('span');
  sectionsStatus.className = 'hint';
  sectionsStatus.id = 'manage-sections-status';
  sectionsAdd.appendChild(sectionsStatus);

  // --- Notebooks: owned notebooks (dynamic, deletable). Created from the
  // reader's + menu; this page manages, it does not create them.
  const nbsList = $('#manage-notebooks-list', view);
  const nbs = (state.notes || []).filter((n) => n.kind === 'ipynb');
  if (!nbs.length) nbsList.appendChild(manageHintEl('No notebooks yet.'));
  nbs.forEach((n) => {
    const tag = n.language ? (NB_LANG_TAG[String(n.language).toLowerCase()] || String(n.language)) : null;
    nbsList.appendChild(manageDynamicRow(n, tag));
  });

  // --- Notes: notes.md (Master, Edit, no delete) + owned markdown notes
  // (deletable).
  const notesList = $('#manage-notes-list', view);
  const mds = (state.notes || []).filter((n) => n.kind === 'md');
  if (!mds.length) notesList.appendChild(manageHintEl('No notes yet.'));
  mds.forEach((n) => {
    notesList.appendChild(n.name === 'notes.md' ? manageMasterRow() : manageDynamicRow(n, null));
  });
}

/* Add-source controls for a name-only project: a file (plain add, or
   ✨ Import with AI for PDFs — same preview → Apply as before, applied
   into this project), or a URL link. */
function renderManageSourceAdd() {
  const host = $('#manage-source-add', view);
  if (!host) return;
  host.innerHTML = `
    <div class="manage-add-source">
      <button type="button" class="mini-btn" id="manage-source-file-btn">Add file</button>
      <span class="hint" id="manage-source-file-hint"></span>
      <span class="manage-source-actions" id="manage-source-actions" hidden>
        <button type="button" class="mini-btn" id="manage-source-add">Add as source</button>
        <button type="button" class="mini-btn" id="manage-source-ai" disabled>✨ Import with AI</button>
      </span>
      <span class="form-error" id="manage-source-status"></span>
      <div class="manage-url-row">
        <input type="url" id="manage-source-url" placeholder="https://docs.google.com/presentation/d/… or https://www.youtube.com/watch?v=…">
        <button type="button" class="mini-btn" id="manage-source-url-add">Add link</button>
      </div>
    </div>`;
  let pendingFile = null;
  $('#manage-source-file-btn', host).addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.docx,.doc,.mp4,.webm,.mov,.mkv,.m4v,.ppt,.pptx,.key';
    input.addEventListener('change', () => {
      const f = input.files?.[0];
      if (!f) return;
      pendingFile = f;
      const hint = $('#manage-source-file-hint', host);
      const kind = kindFromExtension(f.name);
      hint.textContent = kind ? `Detected kind: ${kindLabel(kind)} — ${f.name}` : f.name;
      $('#manage-source-actions', host).hidden = false;
      const aiBtn = $('#manage-source-ai', host);
      const isPdf = /\.pdf$/i.test(f.name);
      aiBtn.disabled = !isPdf;
      aiBtn.title = isPdf ? '' : 'AI import needs a PDF file';
    });
    input.click();
  });
  $('#manage-source-add', host).addEventListener('click', async () => {
    if (!pendingFile) return;
    const statusEl = $('#manage-source-status', host);
    statusEl.textContent = '';
    const form = new FormData();
    form.append('file', pendingFile);
    try {
      await api(`/api/projects/${encodeURIComponent(state.project.slug)}/source`, { method: 'POST', body: form });
      await renderManagePage(state.project.slug);
      setManageStatus(`Added ${pendingFile.name} as the source.`);
    } catch (err) {
      statusEl.textContent = err.message;
    }
  });
  $('#manage-source-ai', host).addEventListener('click', () => {
    if (!pendingFile) return;
    proposeAiImport({
      file: pendingFile,
      title: state.project.title,
      applyToSlug: state.project.slug,
      statusEl: $('#manage-source-status', host),
      button: $('#manage-source-ai', host),
    });
  });
  $('#manage-source-url-add', host).addEventListener('click', async () => {
    const url = $('#manage-source-url', host).value.trim();
    const statusEl = $('#manage-source-status', host);
    statusEl.textContent = '';
    if (!url) { statusEl.textContent = 'Paste a URL first.'; return; }
    try {
      await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/source`, 'POST', { url });
      await renderManagePage(state.project.slug);
      setManageStatus('Added the link as the source.');
    } catch (err) {
      statusEl.textContent = err.message;
    }
  });
}

async function manageAddMaterialFile(file) {
  const form = new FormData();
  form.append('file', file);
  try {
    const created = await api(`/api/projects/${encodeURIComponent(state.project.slug)}/materials`, { method: 'POST', body: form });
    await renderManagePage(state.project.slug);
    setManageStatus(`Added ${created?.label || file.name}.`);
  } catch (err) {
    const el = $('#manage-material-status', view);
    if (el) el.textContent = err.message;
  }
}

/* Project Markdown export: GET the ZIP the server builds (notes.md +
   owned notes verbatim, owned notebooks converted, assets/ bundled) and
   download it as <slug>-export.zip. */
async function exportProject() {
  const slug = state.project.slug;
  setManageStatus('Preparing export…');
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(slug)}/export`);
    if (!res.ok) {
      let msg = `Export failed (${res.status})`;
      try { const data = await res.json(); if (data && data.error) msg = data.error; } catch { /* keep default */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    downloadBlob(blob, `${slug}-export.zip`, 'application/zip');
    setManageStatus('Export downloaded.');
  } catch (err) {
    setManageStatus(err.message, 'error');
  }
}

/* ---------------- add project modal ---------------- */

function openAddProjectModal() {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.id = 'add-project-modal';
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="add-project-title">
      <h2 id="add-project-title">Add a project</h2>
      <p class="modal-sub">Name it first — you add the book, slides, or video from its Management page.</p>
      <form id="add-project-form">
        <label for="ap-title">Title</label>
        <input type="text" id="ap-title" name="title" placeholder="e.g. Machine Learning — Lecture 1" required>

        <div class="form-error" id="ap-error"></div>
        <div class="modal-actions">
          <button type="button" id="ap-cancel">Cancel</button>
          <button type="submit" class="primary" id="ap-submit">Add project</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
  $('#ap-cancel', overlay).addEventListener('click', closeModal);

  $('#add-project-form', overlay).addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('#ap-error', overlay);
    const submitBtn = $('#ap-submit', overlay);
    errBox.textContent = '';
    const title = $('#ap-title', overlay).value.trim();
    if (!title) { errBox.textContent = 'Please give the project a title.'; return; }
    submitBtn.disabled = true;
    submitBtn.textContent = 'Adding…';
    try {
      // Name-only creation (user 2026-11-13): no file or URL at this step.
      // The new project lands on its Management page, where the source goes.
      const created = await apiJson('/api/projects', 'POST', { title });
      closeModal();
      if (created && created.slug) {
        location.hash = `#/manage/${encodeURIComponent(created.slug)}`;
      } else {
        renderHome();
      }
    } catch (err) {
      errBox.textContent = err.message;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Add project';
    }
  });

  $('#ap-title', overlay).focus();
}

function closeModal() {
  const existing = document.getElementById('add-project-modal');
  if (existing) existing.remove();
}

/* ---------------- AI import (v1.1) ---------------- */

/* Ask the backend to draft an outline + note skeleton for the chosen PDF.
   Nothing is written by this call. A 503 (LLM unconfigured) or 400 (bad PDF)
   shows inline and leaves the plain path working. `applyToSlug` targets an
   existing name-only project (Management page); without it the preview
   creates a new project. */
async function proposeAiImport({ file, title, applyToSlug, statusEl, button }) {
  statusEl.textContent = '';
  button.disabled = true;
  button.textContent = 'Asking AI…';
  const form = new FormData();
  form.append('file', file);
  if (title) form.append('title', title);
  try {
    const data = await api('/api/import/ai/propose', { method: 'POST', body: form });
    // Contract delta (live backend, 2026-11-11): propose returns the proposal
    // fields spread at the top level — {outline, noteSkeleton, chapterMap,
    // title, pagesExtracted, numPages} — not nested under `proposal`.
    // Accept both shapes; keep only the three proposal fields for apply.
    const raw = (data && data.proposal) || data;
    if (!raw || !Array.isArray(raw.outline)
      || typeof raw.noteSkeleton !== 'string'
      || !raw.chapterMap || typeof raw.chapterMap !== 'object') {
      throw new Error('The AI import returned no proposal.');
    }
    openAiPreviewModal(file, title, {
      outline: raw.outline,
      noteSkeleton: raw.noteSkeleton,
      chapterMap: raw.chapterMap,
    }, { applyToSlug });
  } catch (err) {
    statusEl.textContent = /not configured/i.test(err.message)
      ? 'LLM not configured — add LLM_API_KEY and LLM_MODEL to server/.env'
      : err.message;
  } finally {
    button.disabled = false;
    button.textContent = '✨ Import with AI';
  }
}

function closeAiPreviewModal() {
  const existing = document.getElementById('ai-preview-modal');
  if (existing) existing.remove();
}

/* Fill with AI for Materials — a conversation that proposes URL-based
   materials (YouTube videos + plain links). The thread lives only while
   the modal is open. A new proposal REPLACES the pending one in the
   preview (the old one is gone — only the latest can be applied); Apply
   writes only the pending proposal (deduped server-side) and the thread
   stays open, so the user can keep refining with follow-ups. */
let aiMaterialsState = null; // {slug, messages, proposal} while the modal is open

function closeAiMaterialsModal() {
  const existing = document.getElementById('ai-materials-modal');
  if (existing) existing.remove();
  aiMaterialsState = null;
}

/* The thread as sent to the server: the last 6 turns, with each
   assistant turn carrying its proposal inline — so a follow-up like
   "only the first 6" has the previous proposal in context. */
function aiMaterialsThreadForSend() {
  return aiMaterialsState.messages.slice(-6).map((m) => {
    if (m.role !== 'assistant' || !m.proposal) return { role: m.role, content: m.content };
    const lines = m.proposal.map((p) => `- ${p.title} (${p.kind}): ${p.url}`).join('\n');
    const sections = Array.isArray(m.sections) ? m.sections : [];
    const sectionLines = sections
      .map((s) => `- ${s.name}: ${s.notebooks.map((n) => n.name).join(', ')}`).join('\n');
    return {
      role: 'assistant',
      content: `${m.content}\nMaterials proposed:\n${lines}${sectionLines ? `\nSections proposed:\n${sectionLines}` : ''}`,
    };
  });
}

function sectionNotebookCount(proposal) {
  return (proposal?.sections ?? []).reduce((n, s) => n + (s.notebooks?.length || 0), 0);
}

function renderAiMaterialsThread() {
  const thread = document.getElementById('ai-materials-thread');
  if (!thread || !aiMaterialsState) return;
  thread.innerHTML = '';
  aiMaterialsState.messages.forEach((msg) => {
    const el = document.createElement('div');
    el.className = `ai-msg ai-msg-${msg.role}`;
    el.textContent = msg.content;
    thread.appendChild(el);
  });
  thread.scrollTop = thread.scrollHeight;
}

function renderAiMaterialsProposal() {
  const host = document.getElementById('ai-materials-proposal');
  const applyBtn = document.getElementById('ai-materials-apply');
  const statusEl = document.getElementById('ai-materials-apply-status');
  if (!host || !aiMaterialsState) return;
  const proposal = aiMaterialsState.proposal;
  host.innerHTML = '';
  if (!proposal) {
    host.appendChild(manageHintEl('No proposal yet — describe the materials you want.'));
    if (applyBtn) applyBtn.disabled = true;
    return;
  }
  const nbCount = sectionNotebookCount(proposal);
  if (!proposal.materials.length && !nbCount) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = proposal.skipped?.length
      ? 'No new materials — the proposed items are already in the project.'
      : 'The AI proposed no usable materials.';
    host.appendChild(p);
    if (applyBtn) applyBtn.disabled = true;
    return;
  }
  if (proposal.materials.length) {
    const list = document.createElement('div');
    list.className = 'ai-proposal-list';
    proposal.materials.forEach((m) => {
      const row = document.createElement('div');
      row.className = 'ai-proposal-row';
      const name = document.createElement('span');
      name.className = 'files-row-name';
      name.textContent = m.title;
      const tag = document.createElement('span');
      tag.className = 'files-tag';
      tag.textContent = kindLabel(m.kind);
      const link = document.createElement('a');
      link.className = 'ai-proposal-url';
      link.href = m.url;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = m.url;
      row.append(name, tag, link);
      list.appendChild(row);
    });
    host.appendChild(list);
  }
  // Sections (repo notebooks, right pane): one block per section,
  // each notebook as a row with its file name.
  (proposal.sections ?? []).forEach((section) => {
    const sec = document.createElement('div');
    sec.className = 'ai-proposal-section';
    const head = document.createElement('div');
    head.className = 'ai-proposal-section-name';
    head.textContent = `${section.name} — ${section.notebooks.length} notebook${section.notebooks.length === 1 ? '' : 's'}`;
    sec.appendChild(head);
    section.notebooks.forEach((nb) => {
      const row = document.createElement('div');
      row.className = 'ai-proposal-row ai-proposal-nb-row';
      const name = document.createElement('span');
      name.className = 'files-row-name';
      name.textContent = nb.name;
      const tag = document.createElement('span');
      tag.className = 'files-tag';
      tag.textContent = 'notebook';
      row.append(name, tag);
      sec.appendChild(row);
    });
    host.appendChild(sec);
  });
  // Repos: what each repo contributes (packages from its manifests,
  // support files, skipped files).
  (proposal.repos ?? []).filter((r) => !r.error).forEach((repo) => {
    const bits = [`${repo.owner}/${repo.repo}: ${repo.notebookCount} notebook${repo.notebookCount === 1 ? '' : 's'}`];
    if (repo.packages?.length) bits.push(`needs ${repo.packages.join(', ')}`);
    if (repo.supportFileCount) bits.push(`${repo.supportFileCount} support file${repo.supportFileCount === 1 ? '' : 's'}`);
    if (repo.skippedCount) bits.push(`${repo.skippedCount} skipped (too large / binary)`);
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = bits.join(' · ');
    host.appendChild(p);
  });
  // Missing Python packages: installed into the container at Apply.
  if (proposal.missingPackages?.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = `Will install: ${proposal.missingPackages.map((m) => m.package).join(', ')} (missing Python packages)`;
    host.appendChild(p);
  }
  if (applyBtn) {
    const counts = [];
    if (proposal.materials.length) counts.push(`${proposal.materials.length} material${proposal.materials.length === 1 ? '' : 's'}`);
    if (nbCount) counts.push(`${nbCount} notebook${nbCount === 1 ? '' : 's'}`);
    applyBtn.disabled = !!proposal.applied;
    applyBtn.textContent = proposal.applied ? 'Applied ✓' : `Apply — add ${counts.join(' + ')}`;
  }
  if (statusEl && !proposal.applied) {
    const bits = [];
    if (proposal.dropped) bits.push(`${proposal.dropped} dropped (invalid URL)`);
    if (proposal.skipped?.length) bits.push(`${proposal.skipped.length} already in the project`);
    if (proposal.sectionsSkipped?.length) bits.push(`${proposal.sectionsSkipped.length} notebook${proposal.sectionsSkipped.length === 1 ? '' : 's'} already in the project`);
    statusEl.textContent = bits.join(' · ');
  }
}

function openAiMaterialsModal(slug) {
  closeAiMaterialsModal();
  aiMaterialsState = { slug, messages: [], proposal: null };
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay ai-materials-overlay';
  overlay.id = 'ai-materials-modal';
  overlay.innerHTML = `
    <div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="ai-materials-title">
      <h2 id="ai-materials-title">Fill with AI — materials</h2>
      <div class="ai-thread" id="ai-materials-thread"></div>
      <div class="ai-materials-input-row">
        <input type="text" id="ai-materials-input" placeholder="e.g. Add the lecture videos for chapters 1–12, or paste URLs">
        <button type="button" class="primary" id="ai-materials-send">Send</button>
      </div>
      <div class="form-error" id="ai-materials-error"></div>
      <h3>Proposal</h3>
      <div id="ai-materials-proposal"></div>
      <div class="form-error" id="ai-materials-apply-status"></div>
      <div class="modal-actions">
        <button type="button" id="ai-materials-close">Close</button>
        <button type="button" class="primary" id="ai-materials-apply" disabled>Apply</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  renderAiMaterialsThread();
  renderAiMaterialsProposal();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAiMaterialsModal(); });
  $('#ai-materials-close', overlay).addEventListener('click', closeAiMaterialsModal);
  const send = () => sendAiMaterialsMessage();
  $('#ai-materials-send', overlay).addEventListener('click', send);
  $('#ai-materials-input', overlay).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      send();
    }
  });
  $('#ai-materials-apply', overlay).addEventListener('click', applyAiMaterialsProposal);
  $('#ai-materials-input', overlay).focus();
}

async function sendAiMaterialsMessage() {
  const overlay = document.getElementById('ai-materials-modal');
  if (!overlay || !aiMaterialsState) return;
  const input = $('#ai-materials-input', overlay);
  const errBox = $('#ai-materials-error', overlay);
  const sendBtn = $('#ai-materials-send', overlay);
  const text = (input.value || '').trim();
  errBox.textContent = '';
  if (!text) return;
  if (text.length > 2000) {
    errBox.textContent = 'Keep the request under 2000 characters.';
    return;
  }
  aiMaterialsState.messages.push({ role: 'user', content: text });
  input.value = '';
  renderAiMaterialsThread();
  sendBtn.disabled = true;
  sendBtn.textContent = 'Asking…';
  try {
    const data = await apiJson(
      `/api/projects/${encodeURIComponent(aiMaterialsState.slug)}/materials/ai/propose`,
      'POST',
      { messages: aiMaterialsThreadForSend() },
    );
    const materials = Array.isArray(data?.materials) ? data.materials : [];
    const sections = Array.isArray(data?.sections) ? data.sections : [];
    const repos = Array.isArray(data?.repos) ? data.repos : [];
    const missingPackages = Array.isArray(data?.missingPackages) ? data.missingPackages : [];
    const nbCount = sections.reduce((n, s) => n + (s.notebooks?.length || 0), 0);
    const note = typeof data?.note === 'string' && data.note.trim() ? data.note.trim() : '';
    const assistantText = note
      || (materials.length || nbCount
        ? `Proposed ${materials.length} material${materials.length === 1 ? '' : 's'}${nbCount ? ` + ${nbCount} notebook${nbCount === 1 ? '' : 's'}` : ''}.`
        : 'No usable materials proposed.');
    aiMaterialsState.messages.push({ role: 'assistant', content: assistantText, proposal: materials, sections });
    // A new proposal replaces the pending one — only the latest applies.
    aiMaterialsState.proposal = {
      materials,
      sections,
      repos,
      missingPackages,
      dropped: data?.dropped || 0,
      skipped: Array.isArray(data?.skipped) ? data.skipped : [],
      sectionsSkipped: Array.isArray(data?.sectionsSkipped) ? data.sectionsSkipped : [],
      note,
      applied: false,
    };
    renderAiMaterialsThread();
    renderAiMaterialsProposal();
  } catch (err) {
    errBox.textContent = /not configured/i.test(err.message)
      ? 'LLM not configured — add LLM_API_KEY and LLM_MODEL to server/.env'
      : err.message;
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = 'Send';
  }
}

async function applyAiMaterialsProposal() {
  const overlay = document.getElementById('ai-materials-modal');
  if (!overlay || !aiMaterialsState?.proposal) return;
  const proposal = aiMaterialsState.proposal;
  if (proposal.applied) return;
  if (!proposal.materials?.length && !sectionNotebookCount(proposal)) return;
  const applyBtn = $('#ai-materials-apply', overlay);
  const statusEl = $('#ai-materials-apply-status', overlay);
  const errBox = $('#ai-materials-error', overlay);
  applyBtn.disabled = true;
  applyBtn.textContent = 'Applying…';
  try {
    const data = await apiJson(
      `/api/projects/${encodeURIComponent(aiMaterialsState.slug)}/materials/ai/apply`,
      'POST',
      {
        materials: proposal.materials,
        sections: proposal.sections,
        repos: (proposal.repos ?? []).filter((r) => !r.error)
          .map((r) => ({ owner: r.owner, repo: r.repo, branch: r.branch })),
        missingPackages: proposal.missingPackages,
      },
    );
    const added = Array.isArray(data?.added) ? data.added : [];
    const skipped = Array.isArray(data?.skipped) ? data.skipped : [];
    const nbAdded = (data?.sections ?? []).reduce((n, s) => n + (s.added?.length || 0), 0);
    const nbSkipped = (data?.sectionsSkipped ?? []).length;
    const sfAdded = data?.supportFiles?.added?.length || 0;
    const sfSkipped = data?.supportFiles?.skipped?.length || 0;
    const installed = (data?.installs ?? []).filter((i) => i.ok);
    const failedInstalls = (data?.installs ?? []).filter((i) => !i.ok);
    proposal.applied = true;
    const bits = [];
    if (added.length) bits.push(`${added.length} material${added.length === 1 ? '' : 's'} added`);
    if (skipped.length) bits.push(`${skipped.length} already in the project`);
    if (nbAdded) bits.push(`${nbAdded} notebook${nbAdded === 1 ? '' : 's'} added`);
    if (nbSkipped) bits.push(`${nbSkipped} notebook${nbSkipped === 1 ? '' : 's'} skipped`);
    if (sfAdded) bits.push(`${sfAdded} support file${sfAdded === 1 ? '' : 's'}`);
    if (sfSkipped) bits.push(`${sfSkipped} support file${sfSkipped === 1 ? '' : 's'} skipped`);
    if (installed.length) bits.push(`installed ${installed.map((i) => i.package).join(', ')}`);
    if (failedInstalls.length) {
      bits.push(`could not install ${failedInstalls.map((i) => i.package).join(', ')}`);
      errBox.textContent = failedInstalls
        .map((i) => `${i.package}: ${(i.error || 'install failed').slice(0, 200)}`).join(' — ');
    }
    statusEl.textContent = bits.join(' · ') || 'Nothing new added.';
    renderAiMaterialsProposal();
    // Refresh the Materials list behind the modal (the modal itself is
    // body-level, so the re-render leaves it open for follow-ups).
    renderManagePage(aiMaterialsState.slug);
  } catch (err) {
    errBox.textContent = err.message;
    applyBtn.disabled = false;
    const counts = [];
    if (proposal.materials?.length) counts.push(`${proposal.materials.length} material${proposal.materials.length === 1 ? '' : 's'}`);
    const nbCount = sectionNotebookCount(proposal);
    if (nbCount) counts.push(`${nbCount} notebook${nbCount === 1 ? '' : 's'}`);
    applyBtn.textContent = `Apply — add ${counts.join(' + ')}`;
  }
}

/* Preview what the AI drafted, before anything is written. The note skeleton
   is headings only — blank sections for the user to write in himself.
   `opts.applyToSlug` applies into an existing name-only project instead of
   creating one (the title field is then hidden — the project already has one). */
function openAiPreviewModal(file, title, proposal, opts = {}) {
  const applyToSlug = opts.applyToSlug || null;
  closeAiPreviewModal();
  const outline = Array.isArray(proposal.outline) ? proposal.outline : [];
  const skeleton = typeof proposal.noteSkeleton === 'string' ? proposal.noteSkeleton : '';
  const chapterMap = (proposal.chapterMap && typeof proposal.chapterMap === 'object')
    ? proposal.chapterMap : {};
  const skeletonHeadings = headingsFromMarkdown(skeleton);

  const mapRows = outline.map((ch) => {
    const idx = chapterMap[normalizeHeading(ch.title)];
    const target = typeof idx === 'number' && skeletonHeadings[idx]
      ? `note heading ${idx + 1} — “${skeletonHeadings[idx].text}”`
      : 'no matching note heading';
    return `<li>${esc(ch.title || '')} → ${esc(target)}</li>`;
  }).join('');
  const mapHtml = outline.length
    ? `<ul class="ai-map-list">${mapRows}</ul>`
    : '<p class="hint">No chapter → note mapping was returned.</p>';

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay ai-preview-overlay';
  overlay.id = 'ai-preview-modal';
  overlay.innerHTML = `
    <div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="ai-preview-title">
      <h2 id="ai-preview-title">Import with AI — preview</h2>
      <p class="ai-notice">Headings only — your notes stay blank for you to write in.
        AI drafts the chapter outline and empty note sections; it does not write your notes.</p>

      <h3>Outline</h3>
      ${outline.length
        ? `<ol class="ai-outline-list">${outline.map((ch) => `<li>${esc(ch.title || '')}${ch.page != null ? ` <span class="chapter-page">p. ${ch.page}</span>` : ''}</li>`).join('')}</ol>`
        : '<p class="hint">No outline was returned.</p>'}

      <h3>Note skeleton (headings only)</h3>
      <div class="ai-skeleton" id="ai-skeleton"></div>

      <h3>Chapter → note mapping</h3>
      ${mapHtml}

      ${applyToSlug ? '' : `
      <label for="ai-title">Project title</label>
      <input type="text" id="ai-title" value="${esc(title || '')}"
             placeholder="e.g. Machine Learning — Lecture 1">
      `}

      <div class="form-error" id="ai-apply-error"></div>
      <div class="modal-actions">
        <button type="button" id="ai-cancel">Cancel</button>
        <button type="button" class="primary" id="ai-apply">${applyToSlug ? 'Apply to this project' : 'Apply — create project'}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const skelEl = $('#ai-skeleton', overlay);
  skelEl.innerHTML = window.marked ? window.marked.parse(skeleton || '') : esc(skeleton || '');
  if (!skeleton.trim()) skelEl.innerHTML = '<p class="hint">Empty skeleton.</p>';

  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAiPreviewModal(); });
  $('#ai-cancel', overlay).addEventListener('click', closeAiPreviewModal);

  $('#ai-apply', overlay).addEventListener('click', async () => {
    const errBox = $('#ai-apply-error', overlay);
    const applyBtn = $('#ai-apply', overlay);
    errBox.textContent = '';
    let currentTitle = title || '';
    if (!applyToSlug) {
      currentTitle = ($('#ai-title', overlay).value || '').trim();
      if (!currentTitle) {
        errBox.textContent = 'Give the project a title, then Apply.';
        return;
      }
    }
    applyBtn.disabled = true;
    applyBtn.textContent = 'Applying…';
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('proposal', JSON.stringify(proposal));
      let created;
      if (applyToSlug) {
        created = await api(`/api/projects/${encodeURIComponent(applyToSlug)}/import/ai/apply`, { method: 'POST', body: form });
      } else {
        form.append('title', currentTitle);
        created = await api('/api/import/ai/apply', { method: 'POST', body: form });
      }
      closeAiPreviewModal();
      closeModal();
      const project = created && created.project ? created.project : created;
      if (project && project.slug) {
        if (applyToSlug) {
          // Back to the Management page — re-render in place when already
          // there (setting the same hash is a no-op).
          const target = `#/manage/${encodeURIComponent(project.slug)}`;
          if (location.hash === target) renderManagePage(project.slug);
          else location.hash = target;
        } else {
          location.hash = `#/project/${encodeURIComponent(project.slug)}`;
        }
      } else {
        renderHome();
      }
    } catch (err) {
      errBox.textContent = err.message && /already exists|conflict|409/i.test(err.message)
        ? 'A project with this title already exists — pick a different title.'
        : err.message;
      applyBtn.disabled = false;
      applyBtn.textContent = applyToSlug ? 'Apply to this project' : 'Apply — create project';
    }
  });
}

/* ---------------- reader ---------------- */

async function openProject(slug) {
  // Leaving the current project: record the notebook cell he is on
  // before the reader state (and the DOM) is reset for the new project.
  saveNotebookPositionNow();
  cancelNbPositionSave();
  resetReaderState();
  view.innerHTML = `<div class="view-error"><p>Loading project…</p></div>`;
  let project;
  try {
    project = await apiGet(`/api/projects/${encodeURIComponent(slug)}`);
  } catch (err) {
    showError('Could not open this project.', err.message);
    return;
  }
  state.project = project;
  state.chapterMap = (project.chapterMap && typeof project.chapterMap === 'object')
    ? project.chapterMap : {};
  // Sections come from project.json (GET /projects/:slug above) — the
  // reader needs them for the Files panel and for restoring section
  // tabs, the same list the Manage page reads. Tolerate old projects
  // without sections[].
  state.sections = Array.isArray(project.sections)
    ? project.sections.filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string'
      && Array.isArray(s.notebooks))
    : [];

  try {
    const notes = await apiGet(`/api/projects/${encodeURIComponent(slug)}/notes`);
    state.notes = Array.isArray(notes) ? notes : [];
  } catch {
    state.notes = [];
  }

  // v1.1: materials + labs. Both are optional — a 404 (older backend, or a
  // project without them) just leaves the switcher / Labs section hidden.
  try {
    const materials = await apiGet(`/api/projects/${encodeURIComponent(slug)}/materials`);
    state.materials = Array.isArray(materials) ? materials : [];
  } catch {
    state.materials = [];
  }

  // Default left tab for a project with no PDF main source: its videos
  // when it has any, else the Markdown preview. PDF projects keep 'pdf'.
  // Reading position is only saved/restored for PDF projects, so a stale
  // stored tab can never override this default.
  if (String(project.kind || '').toLowerCase() !== 'pdf') {
    state.leftTab = defaultLeftTab(project.kind, videoMaterialsList().length > 0);
  }
  try {
    const labs = await apiGet(`/api/projects/${encodeURIComponent(slug)}/labs`);
    const chapters = labs && Array.isArray(labs.chapters) ? labs.chapters
      : (Array.isArray(labs) ? labs : []);
    state.labs = chapters;
  } catch {
    state.labs = [];
  }

  // Repo files for the Files directory: fire-and-forget — the tree
  // shows when it arrives, and a slow or missing tree never blocks
  // opening the project. The slug guard drops a stale response if he
  // switched projects meanwhile.
  apiGet(`/api/projects/${encodeURIComponent(slug)}/repo-files`).then((data) => {
    if (state.project?.slug !== slug) return;
    state.repoFiles = Array.isArray(data?.repos) ? data.repos : [];
    state.repoFilesTruncated = !!data?.truncated;
    refreshFilesLists();
  }).catch(() => { /* leave the repo-files state empty */ });

  // Open tabs: restored from the last session — owned notes, lab tabs,
  // section tabs, and which tab was active (hiding a tab sticks);
  // nothing stored yet → every editable note starts open, as before.
  // Labs/sections validate against what was just fetched, so a stale
  // stored tab never re-opens a deleted file.
  const workTabs = restoreWorkTabs(readStoredOpenTabs(), {
    notes: state.notes, labs: state.labs, sections: state.sections,
  });
  state.openNotes = workTabs.notes;
  state.labTabs = workTabs.labs;
  state.sectionTabs = workTabs.sections;

  await loadAnnotations();

  // Reading position: load the stored per-source positions before the
  // reader renders, and guard the save while the first load is in flight
  // — a fresh load starts at the top, and saving that would clobber the
  // stored position before the restore runs. restoreReadingPosition
  // clears the flag when it finishes.
  loadReadingPosition();
  state.restoringPosition = true;
  // Notebook position: load the stored per-notebook cells before the
  // active tab loads — its loader sets the restore flag from this store.
  loadNotebookPositions();

  // Management page → Edit notes.md: open it as an editable tab this once
  // (pendingNotesMdEditSlug is set by the Manage page and consumed here).
  // Otherwise the default note is the first editable note — notes.md is
  // read-only and never opens in the right pane (it lives in the left preview).
  const editMaster = pendingNotesMdEditSlug === slug;
  pendingNotesMdEditSlug = null;
  if (editMaster && state.notes.some((n) => n.name === 'notes.md')) {
    state.notesMdEditing = true;
    try { await loadNote('notes.md'); }
    catch { state.notesMdEditing = false; }
  } else if (workTabs.active) {
    // The tab he was on: re-open it through its loader (the tab is
    // already registered from the restore above). Anything
    // unresolvable falls through to the default note.
    try {
      if (workTabs.active.kind === 'lab') await loadLab(workTabs.active.chapter, workTabs.active.name);
      else if (workTabs.active.kind === 'section') await loadSectionNotebook(workTabs.active.sectionId, workTabs.active.name);
      else await loadNote(workTabs.active.name);
    } catch { /* fall through to the default below */ }
    if (!state.activeNoteName) {
      const def = defaultEditorNote();
      if (def) {
        try { await loadNote(def.name); }
        catch { /* notebook pane renders empty; tabs still work */ }
      }
    }
  } else {
    const def = defaultEditorNote();
    if (def) {
      try { await loadNote(def.name); }
      catch { /* notebook pane renders empty; tabs still work */ }
    }
  }

  // notes.md opens in the editor only via the Management page's Edit
  // action; the chapter panel resolves chapters against its ## headings
  // either way — keep the cache warm so the resolution works from the
  // first render.
  if (state.notes.some((n) => n.name === 'notes.md')) {
    try {
      const data = await apiGet(`/api/projects/${encodeURIComponent(slug)}/notes/notes.md`);
      syncNotesMdCache(typeof data === 'string' ? data : (data.content ?? ''));
    } catch { /* cache stays null; headings fall back */ }
  }

  renderReaderShell();
  renderChapterPanel();
  await renderReadingPane();
  // Management page → Open link: open the reader on that source this once
  // (pendingOpenSource is set by the Manage page and consumed here).
  // Anything else opens on the stored reading position, as before.
  const openSource = pendingOpenSource?.slug === slug ? pendingOpenSource.sourceId : null;
  pendingOpenSource = null;
  if (openSource) {
    await openReaderSource(openSource);
  } else {
    await restoreReadingPosition();
  }
  // Management page → section row: open that static notebook for this
  // slug (one-shot, consumed on open). A Labs entry opens through the
  // labs API (it lives under notes/labs/); any other section entry opens
  // through the section API. Anything unresolvable leaves the reader on
  // the default note.
  const openNb = pendingSectionNotebook?.slug === slug ? pendingSectionNotebook : null;
  pendingSectionNotebook = null;
  if (openNb) {
    const section = (state.project.sections || []).find((s) => s.id === openNb.sectionId);
    const entry = section?.notebooks?.find((n) => n.name === openNb.name);
    if (entry?.chapter) {
      try { await openLab(entry.chapter, entry.name); } catch { /* reader stays on the default note */ }
    } else if (entry) {
      try { await openSectionNotebook(openNb.sectionId, openNb.name); } catch { /* reader stays on the default note */ }
    }
  }
}

function renderReaderShell() {
  const p = state.project;
  const isPdf = String(p.kind || '').toLowerCase() === 'pdf';
  // The top-bar source switcher is retired for PDF projects: the left
  // pane's tabs (PDF / Slides / Markdown preview) are the switcher now,
  // with the deck picker inside the Slides tab. Other project kinds keep
  // the switcher (they have no left tabs).
  const bookLabel = isPdf
    ? 'Book (PDF)' : `Main source (${kindLabel(p.kind)})`;
  // The switcher only renders when at least one material is actually
  // readable: with every option "download only" the dropdown is a dead
  // control (e.g. a video-only project) and is hidden instead of shown.
  const switcher = !isPdf && state.materials.some((m) => m.hasFile)
    ? `<select id="source-switcher" class="source-switcher" aria-label="Reading source"
         title="Switch reading source">
         <option value="">${esc(bookLabel)}</option>
         ${state.materials.map((m) => `<option value="${esc(m.id)}"${m.hasFile ? '' : ' disabled'}>${esc(m.label || m.id)}${m.hasFile ? '' : ' — download only'}</option>`).join('')}
       </select>`
    : '';
  loadReaderLayout(); // per-project persisted panels + widths, else Notetaking
  loadPopoutMode(); // global pop-out preference (floating / window / ask)
  // Pop-out route (?popout=<pane>): this window shows ONLY that pane.
  // The panels are overridden after the layout load, and nothing here is
  // ever saved back (see saveReaderLayout). The project and the active
  // notebook/video restore exactly as usual, from the same localStorage.
  const popoutPane = parsePopoutPane(location.hash);
  state.popoutPane = popoutPane;
  if (popoutPane) {
    // A pop-out of ai/files shows that tab full-window (the right
    // column on, on that tab); any other pane shows alone.
    state.panels = { nav: false, reading: false, notebook: false, right: false };
    if (popoutPane === 'ai' || popoutPane === 'files') {
      state.panels.right = true;
      state.rightTab = popoutPane;
    } else {
      state.panels[popoutPane] = true;
    }
    document.body.classList.add('popout-window');
    document.title = `${PANEL_TITLES[popoutPane]} — ${p.title || 'Untitled'}`;
  }
  document.body.classList.add('reader-open'); // edge-to-edge: no app header, no view padding
  view.innerHTML = `
    ${popoutPane ? `<div class="popout-banner" id="popout-banner"><span>${esc(PANEL_TITLES[popoutPane])} — opened in a separate window</span><span class="spacer"></span><button type="button" id="popout-close">Close window</button></div>` : ''}
    <div class="reader" id="reader">
      <header class="topbar">
        <a class="back-link" href="#/">‹ Shelf</a>
        <h1>${esc(p.title || 'Untitled')}</h1>
        <button type="button" id="manage-top" title="Manage this project — sources, notes, export">Manage</button>
        <button type="button" id="layout-menu-btn" title="Layout — presets and panels">▦ Layout</button>
        ${switcher}
        <span class="topbar-split">
          <button type="button" id="screenshot-top" title="Drag to select a region of the page to capture">Screenshot</button><button type="button" id="screenshot-top-chevron" class="topbar-chevron" title="Choose an image file from disk" aria-label="Screenshot options">▾</button>
        </span>
        <button type="button" id="admin-top" title="Admin — AI call log, data export/import, sync">Admin</button>
        <button type="button" id="theme-toggle-top" class="theme-toggle"
                title="Switch to dark theme" aria-label="Switch to dark theme">🌙</button>
      </header>
      <nav class="activity-bar activity-bar-left" id="activity-bar-left" aria-label="Activity bar" style="grid-column: 1; grid-row: 2"></nav>
      <aside class="chapter-panel" id="chapter-panel" aria-label="Chapters"></aside>
      <div class="reader-divider" id="divider-nav" data-divider="nav" title="Drag to resize the chapter panel" aria-hidden="true"></div>
      <section class="reading-pane" id="reading-pane" aria-label="Reading pane"></section>
      <div class="reader-divider" id="divider-reading" data-divider="reading" title="Drag to resize the reading and working panes" aria-hidden="true"></div>
      <aside class="notebook-pane" id="notebook-pane" aria-label="Notebook"></aside>
      <div class="reader-divider" id="divider-right" data-divider="right" title="Drag to resize the right column" aria-hidden="true"></div>
      <aside class="right-column" id="right-column" aria-label="Right column">
        <div class="right-body" id="right-body">
          <aside class="ai-column" id="ai-column" aria-label="AI panel"></aside>
          <aside class="files-aside" id="files-aside" aria-label="Files panel"></aside>
          <div class="right-placeholder popout-placeholder" id="right-placeholder" style="display: none"></div>
        </div>
      </aside>
      <nav class="activity-bar activity-bar-right" id="activity-bar-right" aria-label="Activity bar" style="grid-column: 9; grid-row: 2"></nav>
    </div>`;

  const switcherEl = $('#source-switcher', view);
  if (switcherEl) {
    switcherEl.addEventListener('change', () => {
      switchSource(switcherEl.value || null);
    });
  }

  $('#layout-menu-btn', view).addEventListener('click', (e) => {
    openLayoutMenu(e.currentTarget);
  });
  $('#manage-top', view).addEventListener('click', () => {
    location.hash = `#/manage/${encodeURIComponent(state.project.slug)}`;
  });
  $('#screenshot-top', view).addEventListener('click', onTopbarScreenshot);
  $('#screenshot-top-chevron', view).addEventListener('click', (e) => {
    openScreenshotMenu(e.currentTarget, () => activeMdEditor());
  });
  $('#admin-top', view).addEventListener('click', () => { location.hash = '#/admin'; });
  $('#theme-toggle-top', view).addEventListener('click', toggleTheme);
  syncThemeToggle();
  renderActivityBars();
  bindDivider($('#divider-nav', view), 'nav');
  bindDivider($('#divider-reading', view), 'reading');
  bindDivider($('#divider-right', view), 'right');
  // Pop-out buttons (⧉, one per pane header) and Bring-back buttons are
  // re-created by every pane render, so one delegated listener on the
  // reader shell outlives them all.
  $('#reader', view).addEventListener('click', (e) => {
    const popBtn = e.target.closest('[data-popout]');
    if (popBtn) { onPopoutButton(popBtn.dataset.popout, popBtn); return; }
    const backBtn = e.target.closest('[data-bring-back]');
    if (backBtn) bringBackWindowPopout(backBtn.dataset.bringBack);
  });
  const popoutClose = $('#popout-close', view);
  if (popoutClose) popoutClose.addEventListener('click', () => window.close());

  renderFilesPanel();
  renderNotebookPane();
  renderAiColumn();
  applyReaderLayout({ save: false });
  restoreFloatingPanes();
}

/* ---------------- reader layout: persistence ---------------- */

// The AI model choice is global (not per project): one localStorage key,
// like the AV's av-ai-model-v1.
const AI_MODEL_KEY = 'nm-ai-model-v1';

// Pop-out mode is global too (not per project): 'floating' = in-app
// floating window (default), 'window' = a separate browser window,
// 'ask' = the ⧉ button asks each time.
const POPOUT_MODE_KEY = 'nm-popout-mode-v1';

function loadPopoutMode() {
  try {
    state.popoutMode = sanitizePopoutMode(window.localStorage.getItem(POPOUT_MODE_KEY));
  } catch {
    state.popoutMode = 'floating';
  }
}

function setPopoutMode(mode) {
  state.popoutMode = sanitizePopoutMode(mode);
  try {
    window.localStorage.setItem(POPOUT_MODE_KEY, state.popoutMode);
  } catch { /* Storage unavailable — the choice just does not persist. */ }
}

// One localStorage entry per project: {panels, widths, layoutMode, rightTab}.
// Same spirit as the AV's av-dock-v1 key. A missing/corrupt entry means
// the Notetaking default; widths/panels are sanitized on load. Old
// entries (separate ai/files panels + widths) migrate in sanitizePanels
// / sanitizeWidths / sanitizeRightTab — the column is on when either
// old pane was, its width is the wider of the two.
function readerLayoutKey() {
  return `nm-reader-layout:${state.project?.slug || 'default'}`;
}

function loadReaderLayout() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(readerLayoutKey()) || 'null');
    if (!raw || typeof raw !== 'object') return;
    state.panels = sanitizePanels(raw.panels);
    state.widths = sanitizeWidths(raw.widths);
    state.rightTab = sanitizeRightTab(raw);
    state.floating = sanitizeFloating(raw.floating);
    // The mode is re-derived from the panels, so a stored 'focus' (the
    // pre-rename name for Notetaking) migrates by itself; the stored name
    // is still passed through the one-time alias as a fallback.
    state.layoutMode = matchPreset(state.panels)
      || migrateLayoutModeName(raw.layoutMode) || 'custom';
  } catch {
    // Corrupt entry — keep the Notetaking default.
  }
}

function saveReaderLayout() {
  // A pop-out window must never write the layout: it only shows one pane,
  // and saving that would clobber the main window's layout.
  if (state.popoutPane) return;
  try {
    window.localStorage.setItem(readerLayoutKey(), JSON.stringify({
      panels: state.panels,
      widths: state.widths,
      layoutMode: state.layoutMode,
      rightTab: state.rightTab,
      floating: state.floating,
    }));
  } catch {
    // Storage unavailable — the layout simply does not persist.
  }
}

/* ---------------- reading position: persistence ---------------- */

// One localStorage entry per project (see public/readingPosition.js):
// {activeTab, activeSource, positions: {[sourceId]: page}}. Same spirit
// as the layout key above — per-browser reading state, not shared data,
// so it lives in localStorage, not project.json.
function readingPositionKey() {
  return `nm-reading-position:${state.project?.slug || 'default'}`;
}

function loadReadingPosition() {
  try {
    state.readingPosition = parseReadingPosition(
      window.localStorage.getItem(readingPositionKey()),
    );
  } catch {
    state.readingPosition = emptyReadingPosition();
  }
}

/* A source's position is established in this session once it has been
   restored, jumped to, or really scrolled — never by a fresh mount
   sitting at the top. The save only records established sources (see
   saveReadingPosition). */
function markPositionEstablished(sourceId) {
  if (sourceId) state.positionEstablished.add(String(sourceId));
}

function isPositionEstablished(sourceId) {
  return state.positionEstablished.has(String(sourceId));
}

/* Save where he is: the current tab's source + page. Cheap and
   idempotent — only writes when the store actually changed, so the
   scroll handlers can call it on every scroll tick. The Preview tab has
   no page of its own: it records the tab only, so opening the preview
   never overwrites the book page he was on. Suppressed while a restore
   scroll is in flight, and on non-PDF projects (nothing to restore). */
function saveReadingPosition() {
  if (!state.project || state.restoringPosition) return;
  if (String(state.project.kind || '').toLowerCase() !== 'pdf') return;
  let next = state.readingPosition;
  if (state.leftTab === 'preview') {
    next = recordReadingPosition(next, { tab: 'preview' });
  } else if (state.leftTab === 'video') {
    // The video tab records the tab + video only — the seconds are saved
    // by saveVideoPosition (poll / pause / tab switch / unload).
    const vid = state.videoMaterialId;
    next = vid
      ? recordReadingPosition(next, { sourceId: vid, tab: 'video' })
      : recordReadingPosition(next, { tab: 'video' });
  } else {
    const reading = currentReadingPage();
    if (!reading) return;
    // A Slides tab whose deck has not loaded yet reports slide 1 by
    // default — recording that would clobber the deck's stored slide
    // before the load restores it.
    if (state.leftTab === 'slides' && (!state.deckDoc || state.deckMaterialId !== reading.sourceId)) return;
    if (isPositionEstablished(reading.sourceId)) {
      next = recordReadingPosition(next, { sourceId: reading.sourceId, page: reading.page, tab: state.leftTab });
    } else {
      // The source has not been read, restored or scrolled in this
      // session (a fresh load leaves every source but the active one at
      // the top): record that it is the active source, but do NOT
      // overwrite its stored page with the untouched top-of-document
      // position — it will be restored, not overwritten, when he moves
      // in it.
      next = recordReadingPosition(next, { sourceId: reading.sourceId, tab: state.leftTab });
    }
  }
  const prevJson = JSON.stringify(state.readingPosition);
  state.readingPosition = next;
  if (JSON.stringify(next) === prevJson) return;
  try {
    window.localStorage.setItem(readingPositionKey(), JSON.stringify(next));
  } catch {
    // Storage unavailable — the position simply does not persist.
  }
}

/* The page to restore for a source, from the store, clamped to the
   document actually loaded (out of range -> page 1). */
function storedPageFor(sourceId, numPages) {
  return storedPageOrDefault(state.readingPosition, sourceId, numPages);
}

/* Restore the PDF tab's source to its stored page after a source load
   (book or extra PDF): the switch path reloads the container at the top,
   so without this a source switch would always land on page 1. No-op
   when nothing is stored for the source. */
function restorePdfSourcePosition(sourceId) {
  if (!state.pdfDoc || state.pdfSourceId !== sourceId) return;
  const page = storedPageFor(sourceId, state.pdfDoc.numPages);
  if (page > 1) {
    markPositionEstablished(sourceId);
    scrollBookToPage(page, { behavior: 'auto' });
  }
}

/* Same for a deck load: the container is rebuilt at the top on every deck
   switch, so the deck returns to the slide it was left on. */
function restoreDeckPosition(materialId) {
  if (!state.deckDoc || state.deckMaterialId !== materialId) return;
  const slide = storedPageFor(materialId, state.deckDoc.numPages);
  if (slide > 1) {
    markPositionEstablished(materialId);
    scrollDeckToPage(slide, { behavior: 'auto' });
  }
}

/* Restore the reader to where he was, on project open: the last-active
   tab + source at its stored page/slide. Anything stale — a source that
   no longer exists, a page past the end — falls back to the PDF tab at
   page 1, and the project still opens. The flag guards the save while
   the restore scroll is in flight (a fresh load starts at the top). */
async function restoreReadingPosition() {
  state.restoringPosition = true;
  try {
    if (String(state.project?.kind || '').toLowerCase() !== 'pdf') return;
    const stored = state.readingPosition;
    if (stored.activeTab === 'video') {
      const mat = videoMaterialsList().find((m) => String(m.id) === String(stored.activeSource));
      if (mat) {
        state.videoMaterialId = mat.id;
        setLeftTab('video');
        await ensureVideoLoaded(mat.id);
        return;
      }
      // Stale video (removed from the project): fall through to the PDF
      // default below — the stale-source branch lands on the book at
      // page 1, not on a page that belonged to another source.
    }
    if (stored.activeTab === 'slides') {
      const target = resolveAnchorTarget(stored.activeSource, state.materials);
      if (target.target === 'material' && target.kind === 'slides') {
        // Pre-seed the deck choice so the Slides tab opens on the stored
        // deck instead of the chapter's deck (see setLeftTab/applyLeftTab),
        // and pin it to the current chapter so a later chapter click still
        // re-resolves the deck the usual way.
        state.deckMaterialId = target.id;
        state.deckChapter = state.activeChapter ?? null;
        setLeftTab('slides');
        await ensureDeckLoaded(target.id);
        if (state.deckDoc && state.deckMaterialId === target.id) {
          markPositionEstablished(target.id);
          scrollDeckToPage(storedPageFor(target.id, state.deckDoc.numPages), { behavior: 'auto' });
        }
        return;
      }
      // Stale deck: the source he was on no longer exists — fall back to
      // the PDF tab at page 1 (not the book's stored page, which belongs
      // to a different source he was not on).
      setLeftTab('pdf');
      await ensurePdfSourceLoaded(PAGE_ANCHOR_SOURCE_BOOK);
      if (state.pdfDoc) {
        markPositionEstablished(PAGE_ANCHOR_SOURCE_BOOK);
        scrollBookToPage(1, { behavior: 'auto' });
      }
      return;
    }
    if (stored.activeTab === 'preview') {
      setLeftTab('preview');
      return;
    }
    let sourceId = PAGE_ANCHOR_SOURCE_BOOK;
    const target = resolveAnchorTarget(stored.activeSource, state.materials);
    if (target.target === 'material' && target.kind === 'pdf') {
      sourceId = target.id;
    } else if (stored.activeSource !== PAGE_ANCHOR_SOURCE_BOOK) {
      // Stale PDF source (an extra PDF that no longer exists): page 1,
      // not the book's stored page.
      setLeftTab('pdf');
      await ensurePdfSourceLoaded(PAGE_ANCHOR_SOURCE_BOOK);
      if (state.pdfDoc) {
        markPositionEstablished(PAGE_ANCHOR_SOURCE_BOOK);
        scrollBookToPage(1, { behavior: 'auto' });
      }
      return;
    }
    setLeftTab('pdf');
    await ensurePdfSourceLoaded(sourceId);
    if (!state.pdfDoc) return; // the document failed to load — leave as is
    markPositionEstablished(sourceId);
    scrollBookToPage(storedPageFor(sourceId, state.pdfDoc.numPages), { behavior: 'auto' });
  } finally {
    state.restoringPosition = false;
  }
}

/* Open the reader on a specific source, from a Management page Open link
   (one-shot via pendingOpenSource, consumed in openProject). 'book' is the
   main PDF; a material id is an extra PDF or a slide deck. Lands on the
   stored page/slide for that source. Anything unresolvable — a source that
   no longer exists, or a non-PDF project — falls back to the stored
   reading position, so the project still opens. */
async function openReaderSource(sourceId) {
  state.restoringPosition = true;
  try {
    if (String(state.project?.kind || '').toLowerCase() !== 'pdf') {
      // No PDF main source: a Manage Open link for a video still lands
      // on the Video tab (the tabbed pane renders for sourceless
      // projects). Anything else falls back to the stored position.
      const videoMat = (state.materials || []).find((m) => String(m.id) === String(sourceId)
        && String(m.kind || '').toLowerCase() === 'video');
      if (videoMat && hasTabbedPaneForKind(state.project?.kind)) {
        state.videoMaterialId = videoMat.id;
        setLeftTab('video');
        await ensureVideoLoaded(videoMat.id);
      }
      return;
    }
    if (!sourceId || sourceId === PAGE_ANCHOR_SOURCE_BOOK) {
      setLeftTab('pdf');
      await ensurePdfSourceLoaded(PAGE_ANCHOR_SOURCE_BOOK);
      if (!state.pdfDoc) return;
      markPositionEstablished(PAGE_ANCHOR_SOURCE_BOOK);
      scrollBookToPage(storedPageFor(PAGE_ANCHOR_SOURCE_BOOK, state.pdfDoc.numPages), { behavior: 'auto' });
      return;
    }
    const videoMat = (state.materials || []).find((m) => String(m.id) === String(sourceId)
      && String(m.kind || '').toLowerCase() === 'video');
    if (videoMat) {
      state.videoMaterialId = videoMat.id;
      setLeftTab('video');
      await ensureVideoLoaded(videoMat.id);
      return;
    }
    const target = resolveAnchorTarget(sourceId);
    if (target.target === 'material' && target.kind === 'slides') {
      // Pre-seed the deck choice so the Slides tab opens on this deck
      // instead of the chapter's deck (same as restoreReadingPosition).
      state.deckMaterialId = target.id;
      state.deckChapter = state.activeChapter ?? null;
      setLeftTab('slides');
      await ensureDeckLoaded(target.id);
      if (state.deckDoc && state.deckMaterialId === target.id) {
        markPositionEstablished(target.id);
        scrollDeckToPage(storedPageFor(target.id, state.deckDoc.numPages), { behavior: 'auto' });
      }
      return;
    }
    if (target.target === 'material' && target.kind === 'pdf') {
      setLeftTab('pdf');
      await ensurePdfSourceLoaded(target.id);
      if (!state.pdfDoc) return;
      markPositionEstablished(target.id);
      scrollBookToPage(storedPageFor(target.id, state.pdfDoc.numPages), { behavior: 'auto' });
      return;
    }
    await restoreReadingPosition();
  } finally {
    state.restoringPosition = false;
  }
}

/* Apply the current panels + widths to the reader grid: the 9-column
   template, which panes are visible, which dividers are live, and the
   activity bars' active states. A layout change re-measures the PDF
   pages (the containers change width) and re-fits the viewers at the
   new width. */
function applyReaderLayout({ save = true } = {}) {
  const reader = $('#reader', view);
  if (!reader) return;
  // A floating pane or one in a separate window occupies no grid track,
  // though it is still "on" — its toggle and checklist stay checked.
  // A pop-out window hides the activity bars (its grid tracks collapse
  // to 0) — it shows one pane only.
  const eff = effectivePanels(state.panels, state.floating, state.windowPopouts);
  reader.style.gridTemplateColumns = gridTemplate(eff, state.widths, { bars: !state.popoutPane });
  const show = (sel, visible) => {
    const el = $(sel, view);
    if (el) el.style.display = visible ? '' : 'none';
  };
  // A pane open in a separate window hides here (its content lives
  // there); a floating pane stays displayed — it is fixed, not gridded.
  show('#chapter-panel', state.panels.nav && !state.windowPopouts.nav);
  show('#reading-pane', state.panels.reading && !state.windowPopouts.reading);
  const notebookWasHidden = $('#notebook-pane', view)?.style.display === 'none';
  show('#notebook-pane', state.panels.notebook && !state.windowPopouts.notebook);
  renderRightColumn();
  // The right column's grid placement must not depend on the stylesheet:
  // a browser holding a cached pre-restructure styles.css has no
  // `.reader .right-column { grid-column: 8 }` rule, so the column
  // auto-placed into the 0px nav track — the toggle flipped state
  // (aria-pressed, 340px track) but the column stayed invisible and the
  // tabs with it. Inline placement keeps it in column 8 whatever CSS is
  // cached; the other panes keep their stylesheet rules, which predate
  // the 9-column grid.
  const rightCol = $('#right-column', view);
  if (rightCol) { rightCol.style.gridColumn = '8'; rightCol.style.gridRow = '2'; }
  const rightDivider = document.getElementById('divider-right');
  if (rightDivider) { rightDivider.style.gridColumn = '7'; rightDivider.style.gridRow = '2'; }
  // Cell editors measure 0 while hidden; re-fit them the moment the
  // working pane comes back into view (preset / panel toggle).
  if (state.panels.notebook && notebookWasHidden) {
    fitCellEditors();
    // A notebook opened while the pane was hidden could not measure its
    // cells for the position restore — retry now that it is visible.
    restorePendingNbPosition();
  }
  const dividerVisible = {
    'divider-nav': eff.nav && eff.reading,
    'divider-reading': eff.reading && eff.notebook,
    'divider-right': eff.right && (eff.notebook || eff.reading),
  };
  Object.entries(dividerVisible).forEach(([id, visible]) => {
    const el = document.getElementById(id);
    if (el) el.style.display = visible ? '' : 'none';
  });
  renderWindowPopoutPlaceholders();
  syncActivityBars();
  if (state.pdfDoc) measurePdfPages();
  if (state.deckDoc) measureDeckPages();
  renderAiColumn();
  if (state.pdfContainer) scheduleRefit(state.pdfContainer, 60);
  if (state.deckContainer) scheduleRefit(state.deckContainer, 60);
  if (save) saveReaderLayout();
}

/* The right column (LeetCode-style): one column hosting Files and Ask
   AI, switched by the right activity bar. A tab whose pane left the
   column shows its placeholder instead — a window-popped tab shows
   "Opened in a new window" + Bring back, a floating tab falls back to
   the other tab (float/dock switch the tab explicitly, so this is only
   a safety net for restored state). Hidden entirely when the column is
   off or both tabs floated out. */
function renderRightColumn() {
  const col = $('#right-column', view);
  if (!col) return;
  const eff = effectivePanels(state.panels, state.floating, state.windowPopouts);
  col.style.display = eff.right ? '' : 'none';
  if (!eff.right) return;
  let tab = state.rightTab;
  if (tab === 'ai' && state.floating.ai && !state.floating.files) tab = 'files';
  if (tab === 'files' && state.floating.files && !state.floating.ai) tab = 'ai';
  state.rightTab = tab;
  const aiBody = $('#ai-column', view);
  const filesBody = $('#files-aside', view);
  const ph = $('#right-placeholder', view);
  const showBody = (el, visible) => { if (el) el.style.display = visible ? '' : 'none'; };
  // A floating pane stays displayed (it is fixed, not gridded) whatever
  // tab is active; a docked pane shows only on its own tab; a
  // window-popped pane hides here (its content lives in the popup).
  showBody(aiBody, !!state.floating.ai || (tab === 'ai' && !state.windowPopouts.ai));
  showBody(filesBody, !!state.floating.files || (tab === 'files' && !state.windowPopouts.files));
  if (ph) {
    const popped = tab === 'ai' ? state.windowPopouts.ai : state.windowPopouts.files;
    if (popped) {
      ph.innerHTML = `<p>Opened in a new window</p><button type="button" data-bring-back="${tab}">Bring back</button>`;
      ph.style.display = '';
    } else {
      ph.style.display = 'none';
    }
  }
}

/* Apply a preset's panels (Reading / Navigation / Notetaking / AI). The mode only
   changes which panes are visible — the chapter, page, active tabs and
   selection survive. */
function applyLayoutPreset(name) {
  if (!LAYOUT_PRESETS[name]) return;
  syncPopoutsWithPanels({ ...LAYOUT_PRESETS[name] });
  state.panels = { ...LAYOUT_PRESETS[name] };
  if (name === 'ai') state.rightTab = 'ai';
  state.layoutMode = name;
  applyReaderLayout();
}

/* Set panels directly (checklist, Chapters button, Ask AI toggle). The
   mode label follows: the matching preset name, or 'custom'. */
function updatePanels(next) {
  syncPopoutsWithPanels(next);
  state.panels = { ...next };
  state.layoutMode = matchPreset(state.panels) || 'custom';
  applyReaderLayout();
}

/* A pane being turned off cannot stay popped out: a floating pane docks
   back first (then hides), a separate window closes (then its
   placeholder goes away with it). Panes staying on are untouched. The
   ai/files tabs live in the right column, so they are on while it is. */
function syncPopoutsWithPanels(next) {
  for (const pane of POPOUT_PANES) {
    const on = pane === 'ai' || pane === 'files' ? !!next.right : !!next[pane];
    if (on) continue;
    if (state.floating[pane]) dockPane(pane, { save: false });
    if (state.windowPopouts[pane]) bringBackWindowPopout(pane, { save: false });
  }
}

/* ---------------- pop-out panes (v1.4) ---------------- */

// The ⧉ button in a pane header. Hidden in a pop-out window (CSS +
// the onPopoutButton guard) — no pop-out from a pop-out.
function popoutButtonHtml(pane) {
  return `<button type="button" class="popout-btn" data-popout="${pane}" title="Pop out this panel">⧉</button>`;
}

function makePopoutButton(pane) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'popout-btn';
  btn.dataset.popout = pane;
  btn.textContent = '⧉';
  btn.title = 'Pop out this panel';
  return btn;
}

const PANE_SELECTORS = {
  nav: '#chapter-panel',
  reading: '#reading-pane',
  notebook: '#notebook-pane',
  ai: '#ai-column',
  files: '#files-aside',
};

function paneElement(pane) {
  return $(PANE_SELECTORS[pane], view);
}

function viewportSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

/* The ⧉ click: a floating pane docks back, a window-popped pane comes
   back, otherwise the remembered mode pops it out (or asks). */
function onPopoutButton(pane, anchorBtn) {
  if (state.popoutPane || !POPOUT_PANES.includes(pane)) return;
  if (state.floating[pane]) { dockPane(pane); return; }
  if (state.windowPopouts[pane]) { bringBackWindowPopout(pane); return; }
  if (state.popoutMode === 'window') { openWindowPopout(pane); return; }
  if (state.popoutMode === 'ask') { openPopoutChoiceMenu(pane, anchorBtn); return; }
  floatPane(pane);
}

function openPopoutChoiceMenu(pane, anchorBtn) {
  const el = document.createElement('div');
  el.className = 'floating-menu popout-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = `
    <button type="button" data-popout-choice="floating">Floating window</button>
    <button type="button" data-popout-choice="window">New browser window</button>`;
  el.querySelector('[data-popout-choice="floating"]').addEventListener('click', () => {
    closeFloatingMenu(); floatPane(pane);
  });
  el.querySelector('[data-popout-choice="window"]').addEventListener('click', () => {
    closeFloatingMenu(); openWindowPopout(pane);
  });
  showFloatingMenu(anchorBtn, el);
}

/* ---------------- in-app floating windows ---------------- */

/* A logical pane is "on" while its grid track is: nav / reading /
   notebook have their own panels flag; ai and files live in the right
   column, so they are on while it is. */
function isPaneOn(pane) {
  if (pane === 'ai' || pane === 'files') return !!state.panels.right;
  return !!state.panels[pane];
}

/* Pop a pane out as a floating window: the grid treats it as closed and
   the pane element itself goes position:fixed at its current rect (or
   its stored one) — the node never moves, so iframes keep playing,
   editors keep their text, and scroll positions survive. A tab that
   floats out leaves the column: the column shows the other tab. */
function floatPane(pane, storedRect) {
  const el = paneElement(pane);
  if (!el || !isPaneOn(pane) || state.floating[pane]) return;
  const rect = storedRect || defaultFloatRect(
    el.getBoundingClientRect(), viewportSize(), FLOAT_PANE_MIN[pane], FLOAT_MIN_HEIGHT,
  );
  state.floating[pane] = clampFloatRect(rect, viewportSize(), FLOAT_PANE_MIN[pane], FLOAT_MIN_HEIGHT);
  if (pane === 'ai' && state.rightTab === 'ai') state.rightTab = 'files';
  if (pane === 'files' && state.rightTab === 'files') state.rightTab = 'ai';
  applyFloatToPane(pane);
  applyReaderLayout();
  refitPaneContent(pane);
  saveReaderLayout();
}

function applyFloatToPane(pane) {
  const el = paneElement(pane);
  const rect = state.floating[pane];
  if (!el || !rect) return;
  el.classList.add('pane-floating');
  state.floatZ += 1;
  el.style.position = 'fixed';
  el.style.left = `${rect.left}px`;
  el.style.top = `${rect.top}px`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
  el.style.zIndex = String(state.floatZ);
  syncFloatChrome(pane);
}

function removeFloatFromPane(pane) {
  const el = paneElement(pane);
  if (!el) return;
  el.classList.remove('pane-floating');
  el.style.position = '';
  el.style.left = '';
  el.style.top = '';
  el.style.width = '';
  el.style.height = '';
  el.style.zIndex = '';
  el.querySelector('.popout-float-bar')?.remove();
  el.querySelector('.popout-resize')?.remove();
}

/* (Re-)attach the float title bar + resize handle. Pane renders rebuild
   innerHTML, which wipes these children — every pane render ends by
   calling this for its pane, so a floating pane never loses its chrome. */
function syncFloatChrome(pane) {
  const el = paneElement(pane);
  if (!el || !state.floating[pane]) return;
  if (!el.querySelector('.popout-float-bar')) {
    const bar = document.createElement('div');
    bar.className = 'popout-float-bar';
    bar.innerHTML = `<span class="popout-float-title">${esc(PANEL_TITLES[pane])}</span>
      <button type="button" class="popout-dock-btn" title="Dock back into the layout">Dock</button>`;
    bar.querySelector('.popout-dock-btn').addEventListener('click', (e) => {
      e.stopPropagation(); dockPane(pane);
    });
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      startFloatDrag(pane, e);
    });
    el.prepend(bar);
  }
  if (!el.querySelector('.popout-resize')) {
    const grip = document.createElement('div');
    grip.className = 'popout-resize';
    grip.title = 'Drag to resize';
    grip.addEventListener('pointerdown', (e) => startFloatResize(pane, e));
    el.appendChild(grip);
  }
}

function applyFloatPosition(pane) {
  const el = paneElement(pane);
  const rect = state.floating[pane];
  if (!el || !rect) return;
  el.style.left = `${rect.left}px`;
  el.style.top = `${rect.top}px`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
}

function bringFloatToFront(pane) {
  const el = paneElement(pane);
  if (!el) return;
  // Renormalize before the counter can overtake the body-level overlays
  // (menus/modals live at z-index 2000): reassign the floating panes
  // 100, 101, ... in DOM order and restart the counter.
  if (state.floatZ >= 1000) {
    const floating = Object.keys(state.floating);
    floating.forEach((p, i) => {
      const fel = paneElement(p);
      if (fel) fel.style.zIndex = String(100 + i);
    });
    state.floatZ = 100 + floating.length;
  }
  state.floatZ += 1;
  el.style.zIndex = String(state.floatZ);
}

/* Drag a floating pane by its title bar (pointer events, document-level
   like bindDivider). The pane stays grabbable: clampFloatRect keeps the
   bar on screen. */
function startFloatDrag(pane, e) {
  const el = paneElement(pane);
  const rect = state.floating[pane];
  if (!el || !rect) return;
  e.preventDefault();
  bringFloatToFront(pane);
  const startX = e.clientX;
  const startY = e.clientY;
  const start = { ...rect };
  const bar = el.querySelector('.popout-float-bar');
  bar?.classList.add('dragging');
  const move = (ev) => {
    state.floating[pane] = clampFloatRect(
      { ...start, left: start.left + (ev.clientX - startX), top: start.top + (ev.clientY - startY) },
      viewportSize(), FLOAT_PANE_MIN[pane], FLOAT_MIN_HEIGHT,
    );
    applyFloatPosition(pane);
  };
  const up = () => {
    bar?.classList.remove('dragging');
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    saveReaderLayout();
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

/* Resize a floating pane by its corner handle. Content refits on
   release (PDF pages, cell editors). */
function startFloatResize(pane, e) {
  const el = paneElement(pane);
  const rect = state.floating[pane];
  if (!el || !rect) return;
  e.preventDefault();
  e.stopPropagation();
  bringFloatToFront(pane);
  const startX = e.clientX;
  const startY = e.clientY;
  const start = { ...rect };
  const move = (ev) => {
    state.floating[pane] = clampFloatRect(
      { ...start, width: start.width + (ev.clientX - startX), height: start.height + (ev.clientY - startY) },
      viewportSize(), FLOAT_PANE_MIN[pane], FLOAT_MIN_HEIGHT,
    );
    applyFloatPosition(pane);
  };
  const up = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    refitPaneContent(pane);
    saveReaderLayout();
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

function dockPane(pane, { save = true } = {}) {
  if (!state.floating[pane]) return;
  delete state.floating[pane];
  removeFloatFromPane(pane);
  // A docked tab takes the column back.
  if (pane === 'ai' || pane === 'files') state.rightTab = pane;
  applyReaderLayout({ save });
  refitPaneContent(pane);
  if (save) saveReaderLayout();
}

/* Re-float every pane stored as floating for this project (after the
   shell renders). No stored geometry → the pane floats where it sits. */
function restoreFloatingPanes() {
  if (state.popoutPane) return;
  for (const pane of POPOUT_PANES) {
    if (state.floating[pane] && isPaneOn(pane)) {
      const rect = state.floating[pane];
      delete state.floating[pane]; // floatPane re-clamps + re-stores it
      floatPane(pane, rect);
    }
  }
}

/* A pane's content measures itself against its box: after a float, dock
   or resize, re-fit what lives inside it. applyReaderLayout already
   refits the PDF/deck containers; the notebook's cell editors only
   re-fit when the pane reappears, so dock/float/resize refits them here. */
function refitPaneContent(pane) {
  if (pane === 'notebook') fitCellEditors();
  if (pane === 'reading') {
    if (state.pdfDoc) measurePdfPages();
    if (state.deckDoc) measureDeckPages();
    if (state.pdfContainer) scheduleRefit(state.pdfContainer, 0);
    if (state.deckContainer) scheduleRefit(state.deckContainer, 0);
  }
}

/* ---------------- separate browser windows ---------------- */

// v1 limitation, stated plainly: the two windows do NOT live-sync.
// Each loads and saves through the server, exactly like having the app
// open in two tabs today. A BroadcastChannel sync is a later round, not
// this one.
function openWindowPopout(pane) {
  if (!state.project || state.windowPopouts[pane]) return;
  const url = `#/project/${encodeURIComponent(state.project.slug)}?popout=${pane}`;
  let win = null;
  try {
    // NOTE: no 'noopener' here on purpose. With 'noopener' window.open
    // returns null (the popup still opens, but the opener gets no handle),
    // and this window needs the handle for the placeholder, the
    // closed-poll and Bring back. The popup is our own app on the same
    // origin, so opener access is harmless.
    win = window.open(url, '_blank');
  } catch { /* popup blocked — fall through to the floating fallback */ }
  if (!win) { floatPane(pane); return; } // blocked → float instead
  state.windowPopouts[pane] = win;
  applyReaderLayout();
  saveReaderLayout();
  startWindowPopoutWatch();
}

function bringBackWindowPopout(pane, { save = true } = {}) {
  const win = state.windowPopouts[pane];
  if (!win) return;
  delete state.windowPopouts[pane];
  try { win.close(); } catch { /* already gone */ }
  applyReaderLayout({ save });
  if (save) saveReaderLayout();
  if (!Object.keys(state.windowPopouts).length) stopWindowPopoutWatch();
}

/* The user may close a popup by hand: poll for closed windows and
   restore their panes automatically. */
function startWindowPopoutWatch() {
  if (state.windowPopoutTimer) return;
  state.windowPopoutTimer = window.setInterval(() => {
    let changed = false;
    for (const pane of Object.keys(state.windowPopouts)) {
      let closed = false;
      try { closed = state.windowPopouts[pane]?.closed; } catch { closed = true; }
      if (closed) { delete state.windowPopouts[pane]; changed = true; }
    }
    if (changed) { applyReaderLayout(); saveReaderLayout(); }
    if (!Object.keys(state.windowPopouts).length) stopWindowPopoutWatch();
  }, 1000);
}

function stopWindowPopoutWatch() {
  if (state.windowPopoutTimer) {
    window.clearInterval(state.windowPopoutTimer);
    state.windowPopoutTimer = null;
  }
}

/* One slim placeholder per pane open in a separate window, sitting in
   that pane's grid slot: "Opened in a new window" + Bring back. Nav /
   reading / notebook only — ai and files leave their placeholder inside
   the right column (renderRightColumn), as the popped tab's body. */
function renderWindowPopoutPlaceholders() {
  const reader = $('#reader', view);
  if (!reader) return;
  for (const pane of ['nav', 'reading', 'notebook']) {
    const sel = `.popout-placeholder[data-pane="${pane}"]`;
    let ph = reader.querySelector(sel);
    if (!state.windowPopouts[pane]) { ph?.remove(); continue; }
    if (!ph) {
      ph = document.createElement('div');
      ph.className = 'popout-placeholder';
      ph.dataset.pane = pane;
      ph.style.gridColumn = String(PANE_GRID_COLUMN[pane]);
      ph.style.gridRow = '2';
      ph.innerHTML = `<p>Opened in a new window</p><button type="button" data-bring-back="${pane}">Bring back</button>`;
      reader.appendChild(ph);
    }
    ph.style.display = '';
  }
}

/* The ✨ Ask AI toggle and the AI column's × are the same action: show
   the right column on the Ask AI tab (with the working pane, like the
   AI preset) or hide the column. */
function toggleAiPanel() {
  if (state.panels.right && state.rightTab === 'ai') {
    updatePanels({ ...state.panels, right: false });
  } else {
    state.rightTab = 'ai';
    updatePanels({ ...state.panels, notebook: true, right: true });
  }
}

/* The topbar Files button: show the right column on the Files tab, or
   hide the column when it is already there. */
function toggleFilesPanel() {
  if (state.panels.right && state.rightTab === 'files') {
    updatePanels({ ...state.panels, right: false });
  } else {
    state.rightTab = 'files';
    updatePanels({ ...state.panels, right: true });
  }
}

/* An AI icon in the right activity bar: open the right column on the
   AI panel with that AI tab active; clicking the already-active one
   collapses the column (same toggle as the Files icon). */
function openAiTab(tab) {
  const t = tab === 'code' || tab === 'markdown' ? tab : 'note';
  if (state.panels.right && state.rightTab === 'ai' && state.aiTab === t) {
    updatePanels({ ...state.panels, right: false });
    return;
  }
  state.aiTab = t;
  state.rightTab = 'ai';
  updatePanels({ ...state.panels, notebook: true, right: true });
}

/* ---------------- activity bars (LeetCode-style) ---------------- */

// Narrow permanent icon strips at the reader's far edges: Chapters on
// the left, Files + the three AI tabs on the right. Icons only — the
// name shows as a hover tooltip (data-label). Clicking an icon opens
// its panel; clicking the active one collapses the column (VS Code
// behaviour). The item lists are the extension point: a future bar item
// is one entry here, with its own active/popped rules.
const ACTIVITY_ICONS = {
  chapters: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r="1.1" fill="currentColor" stroke="none"/></svg>',
  files: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6 3 12l5 6M16 6l5 6-5 6"/></svg>',
  note: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3l1.9 5.6 5.6 1.4-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8z"/></svg>',
  markdown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/></svg>',
};

const LEFT_ACTIVITY_ITEMS = [
  {
    id: 'nav', label: 'Chapters', icon: ACTIVITY_ICONS.chapters,
    isActive: () => !!state.panels.nav,
    isPopped: () => !!(state.floating.nav || state.windowPopouts.nav),
    onClick: () => updatePanels({ ...state.panels, nav: !state.panels.nav }),
  },
];

const RIGHT_ACTIVITY_ITEMS = [
  {
    id: 'files', label: 'Files', icon: ACTIVITY_ICONS.files,
    isActive: () => !!state.panels.right && state.rightTab === 'files',
    isPopped: () => !!(state.floating.files || state.windowPopouts.files),
    onClick: () => toggleFilesPanel(),
  },
  {
    id: 'ai-code', label: 'Code AI', icon: ACTIVITY_ICONS.code,
    isActive: () => !!state.panels.right && state.rightTab === 'ai' && state.aiTab === 'code',
    isPopped: () => !!(state.floating.ai || state.windowPopouts.ai),
    onClick: () => openAiTab('code'),
  },
  {
    id: 'ai-note', label: 'Note AI', icon: ACTIVITY_ICONS.note,
    isActive: () => !!state.panels.right && state.rightTab === 'ai' && state.aiTab === 'note',
    isPopped: () => !!(state.floating.ai || state.windowPopouts.ai),
    onClick: () => openAiTab('note'),
  },
  {
    id: 'ai-md', label: 'Markdown AI', icon: ACTIVITY_ICONS.markdown,
    isActive: () => !!state.panels.right && state.rightTab === 'ai' && state.aiTab === 'markdown',
    isPopped: () => !!(state.floating.ai || state.windowPopouts.ai),
    onClick: () => openAiTab('markdown'),
  },
];

function activityButtonHtml(item) {
  return `<button type="button" class="activity-btn" data-activity="${item.id}"
    data-label="${esc(item.label)}" aria-label="${esc(item.label)}" aria-pressed="false"
    >${item.icon}<span class="activity-dot" aria-hidden="true"></span></button>`;
}

/* Build the two bars once per reader shell (their innerHTML is never
   rebuilt by pane renders, so one wiring survives). Active states and
   popped dots are synced by syncActivityBars on every layout change. */
function renderActivityBars() {
  const left = $('#activity-bar-left', view);
  const right = $('#activity-bar-right', view);
  if (left) left.innerHTML = LEFT_ACTIVITY_ITEMS.map(activityButtonHtml).join('');
  if (right) right.innerHTML = RIGHT_ACTIVITY_ITEMS.map(activityButtonHtml).join('');
  $$('.activity-btn', view).forEach((btn) => {
    const item = [...LEFT_ACTIVITY_ITEMS, ...RIGHT_ACTIVITY_ITEMS]
      .find((i) => i.id === btn.dataset.activity);
    if (item) btn.addEventListener('click', item.onClick);
  });
  syncActivityBars();
}

function syncActivityBars() {
  $$('.activity-btn', view).forEach((btn) => {
    const item = [...LEFT_ACTIVITY_ITEMS, ...RIGHT_ACTIVITY_ITEMS]
      .find((i) => i.id === btn.dataset.activity);
    if (!item) return;
    const active = !!item.isActive();
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.classList.toggle('popped', !!item.isPopped());
  });
}

/* Draggable divider (AV ResizableContainer pattern, without the docking
   system: resize only). Pointer drag on the 7px gutter; the widths are
   applied live and persisted on release. */
function bindDivider(div, key) {
  if (!div) return;
  div.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const start = { ...state.widths };
    const readingEl = $('.reading-pane', view);
    const notebookEl = $('.notebook-pane', view);
    const total = (readingEl?.getBoundingClientRect().width || 0)
      + (notebookEl?.getBoundingClientRect().width || 0);
    const startReadingPx = readingEl?.getBoundingClientRect().width || 0;
    div.classList.add('dragging');
    const move = (ev) => {
      const dx = ev.clientX - startX;
      if (key === 'nav') {
        state.widths.nav = clampNavWidth(start.nav + dx);
      } else if (key === 'right') {
        state.widths.right = clampRightWidth(start.right - dx);
      } else {
        const s = splitReadingNotebook(startReadingPx + dx, total);
        state.widths.readingFr = s.readingFr;
        state.widths.notebookFr = s.notebookFr;
      }
      applyReaderLayout({ save: false });
      if (state.pdfContainer) scheduleRefit(state.pdfContainer, 60);
      if (state.deckContainer) scheduleRefit(state.deckContainer, 60);
    };
    const up = () => {
      div.classList.remove('dragging');
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      saveReaderLayout();
      if (state.pdfContainer) scheduleRefit(state.pdfContainer, 0);
      if (state.deckContainer) scheduleRefit(state.deckContainer, 0);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  });
}

/* ---------------- floating menus (Layout menu, + menu) ---------------- */

// One floating menu at a time, fixed-positioned under its anchor button
// (the AV's LayoutsMenu does the same — the header clips overflow, so an
// in-flow absolute popover would be cut off). Closes on outside click or
// Escape; repositioned to stay inside the viewport.
let floatingMenu = null;

function closeFloatingMenu() {
  if (!floatingMenu) return;
  floatingMenu.el.remove();
  document.removeEventListener('pointerdown', floatingMenu.onOutside, true);
  document.removeEventListener('keydown', floatingMenu.onKey, true);
  floatingMenu = null;
}

function showFloatingMenu(anchorEl, el) {
  closeFloatingMenu();
  document.body.appendChild(el);
  const rect = anchorEl.getBoundingClientRect();
  const mw = el.offsetWidth;
  const mh = el.offsetHeight;
  let left = Math.min(rect.left, window.innerWidth - mw - 8);
  left = Math.max(8, left);
  let top = rect.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  const onOutside = (e) => {
    if (!el.contains(e.target) && !anchorEl.contains(e.target)) closeFloatingMenu();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeFloatingMenu(); }
  };
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  floatingMenu = { el, anchor: anchorEl, onOutside, onKey };
  return el;
}

/* The Layout menu (AV LayoutsMenu pattern): three preset cards with
   miniature split diagrams, plus a Panels checklist to show/hide
   individual panes — so a hidden panel can be restored without picking
   a whole preset. No custom saved layouts (the AV's "+ Save Current
   Layout" is out of scope here). */
function openLayoutMenu(anchorBtn) {
  if (floatingMenu?.anchor === anchorBtn) { closeFloatingMenu(); return; }
  const el = document.createElement('div');
  el.className = 'floating-menu layout-menu';
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', 'Layout');
  // Mini split diagrams: nav is the narrow dark strip, AI the narrow
  // accent strip; reading/working are the wide cells. Reading is one
  // wide cell alone.
  const diagrams = {
    reading: [''],
    navigation: ['nav', ''],
    notetaking: ['', ''],
    ai: ['', '', 'ai'],
  };
  const names = { reading: 'Reading', navigation: 'Navigation', notetaking: 'Notetaking', ai: 'AI' };
  const panelKeys = ['nav', 'reading', 'notebook', 'right'];
  const render = () => {
    el.innerHTML = `
      <div class="layout-grid">
        ${LAYOUT_PRESET_NAMES.map((name) => `
          <div class="layout-card${state.layoutMode === name ? ' active' : ''}" data-layout-preset="${name}" role="menuitem" tabindex="0">
            <div class="layout-diagram">
              ${diagrams[name].map((cls) => `<div class="layout-cell${cls ? ` ${cls}` : ''}"></div>`).join('')}
            </div>
            <div class="layout-card-name">${names[name]}</div>
          </div>`).join('')}
      </div>
      <div class="menu-section">Panels</div>
      <div class="layout-panels">
        ${panelKeys.map((key) => `
          <label class="layout-panel-row">
            <input type="checkbox" data-panel="${key}" ${state.panels[key] ? 'checked' : ''}>
            <span>${{ nav: 'Chapters', reading: 'Reading pane', notebook: 'Working pane', right: 'Right column' }[key]}</span>
          </label>`).join('')}
      </div>
      <div class="menu-section">Pop-out</div>
      <div class="layout-popout">
        ${[['floating', 'Floating window'], ['window', 'New browser window'], ['ask', 'Ask each time']].map(([value, label]) => `
          <label class="layout-panel-row">
            <input type="radio" name="popout-mode" value="${value}" ${state.popoutMode === value ? 'checked' : ''}>
            <span>${label}</span>
          </label>`).join('')}
      </div>`;
    $$('.layout-card', el).forEach((card) => {
      const pick = () => { applyLayoutPreset(card.dataset.layoutPreset); closeFloatingMenu(); };
      card.addEventListener('click', pick);
      card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    });
    $$('.layout-panels input', el).forEach((box) => {
      box.addEventListener('change', () => {
        updatePanels({ ...state.panels, [box.dataset.panel]: box.checked });
        render(); // refresh the active-card highlight; the menu stays open
      });
    });
    $$('.layout-popout input', el).forEach((radio) => {
      radio.addEventListener('change', () => { setPopoutMode(radio.value); });
    });
  };
  render();
  showFloatingMenu(anchorBtn, el);
}

/* ---------------- source switching (v1.1) ---------------- */

function activeSourceLabel() {
  if (!state.activeSourceId) {
    return String(state.project?.kind || '').toLowerCase() === 'pdf'
      ? 'Book (PDF)' : 'Main source';
  }
  const mat = state.materials.find((m) => String(m.id) === String(state.activeSourceId));
  return mat ? (mat.label || mat.id) : 'Material';
}

/* Switch the reading pane to another source. null = the project's main source
   (re-renders the native reader). A material loads its PDF into the existing
   pdf.js viewer; the notebook pane is untouched. A material with no file is
   never selectable (its <option> is disabled). */
async function switchSource(materialId) {
  state.activeSourceId = materialId;
  const pane = $('#reading-pane', view);
  if (!pane) return;
  if (!materialId) {
    await renderReadingPane();
    return;
  }
  const mat = state.materials.find((m) => String(m.id) === String(materialId));
  pane.innerHTML = `<div class="reading-scroll" id="pdf-scroll"><p class="reading-note">Loading ${esc(mat?.label || 'material')}…</p></div>`;
  await loadPdf(
    `/api/projects/${encodeURIComponent(state.project.slug)}/materials/${encodeURIComponent(materialId)}/file`,
    '',
    materialId,
  );
}

/* ---------------- reading pane ---------------- */

async function renderReadingPane() {
  const p = state.project;
  const pane = $('#reading-pane', view);
  if (!pane) return;
  const kind = String(p.kind || '').toLowerCase();
  const fileUrl = `/api/projects/${encodeURIComponent(p.slug)}/file`;
  const sourceUrl = p.url || p.sourceUrl || '';

  if (hasTabbedPaneForKind(kind)) {
    // Tabbed reading pane: PDF | Slides | Video | Markdown preview. The
    // book PDF and the deck PDF live in separate containers so each tab
    // keeps its scroll position; the preview renders a markdown note the
    // user picks (the master notes.md by default). The Video tab only
    // exists when the project has YouTube video materials. A project
    // with no PDF main source (kind null — a title-only project whose
    // materials are videos + notebooks) gets the same tabs: the PDF
    // panel then shows the "no reader yet" note instead of the book,
    // and the Video tab is how the course is watched.
    const hasPdfSource = kind === 'pdf';
    const hasVideos = videoMaterialsList().length > 0;
    // The PDF panel: the book viewer for PDF projects; for a project
    // with no PDF main source, the "no reader yet" note (same wording
    // as the old dead-end branch — the link is the main-source download).
    const pdfPanel = hasPdfSource ? `
          <div class="picker-row picker-row-dark" id="pdf-picker-row" hidden>
            <label>PDF <select id="pdf-picker" aria-label="PDF document"></select></label>
            <button type="button" id="pdf-add-material-btn" class="mini-btn" title="Add a PDF, Word or PowerPoint file to this project">＋ Add</button>
          </div>
          <div class="picker-row picker-row-dark" id="pdf-zoom-row">
            ${zoomControlsHtml('pdf')}
            ${annotToolsHtml()}
          </div>
          <div class="reading-scroll" id="pdf-scroll"><p class="reading-note">Loading PDF…</p></div>` : `
          <div class="reading-scroll" id="pdf-scroll"><p class="reading-note">This project kind has no reader yet.
            <a href="${esc(fileUrl)}">Download the source file</a>.</p></div>`;
    pane.innerHTML = `
      <div class="reading-tabs" id="reading-tabs" role="tablist" aria-label="Reading">
        <button type="button" class="reading-tab${state.leftTab === 'pdf' ? ' active' : ''}" data-left-tab="pdf" role="tab">PDF</button>
        <button type="button" class="reading-tab${state.leftTab === 'slides' ? ' active' : ''}" data-left-tab="slides" role="tab">Slides</button>
        ${hasVideos ? `<button type="button" class="reading-tab${state.leftTab === 'video' ? ' active' : ''}" data-left-tab="video" role="tab">Video</button>` : ''}
        <button type="button" class="reading-tab${state.leftTab === 'preview' ? ' active' : ''}" data-left-tab="preview" role="tab">Markdown preview</button>
        ${popoutButtonHtml('reading')}
      </div>
      <div class="reading-tab-panels">
        <div class="reading-tab-panel" id="panel-pdf" ${state.leftTab === 'pdf' ? '' : 'hidden'}>
          ${pdfPanel}
        </div>
        <div class="reading-tab-panel" id="panel-slides" ${state.leftTab === 'slides' ? '' : 'hidden'}>
          <div class="deck-picker-row">
            <label>Deck <select id="deck-picker" aria-label="Slide deck"></select></label>
            <span class="deck-page-indicator" id="deck-page-indicator"></span>
            <button type="button" id="deck-add-material-btn" class="mini-btn" title="Add a PDF, Word or PowerPoint file to this project">＋ Add</button>
            ${zoomControlsHtml('deck')}
            ${annotToolsHtml()}
          </div>
          <div class="reading-scroll" id="deck-scroll"><p class="reading-note">${state.materials.length ? 'Open the Slides tab to read a deck.' : 'No slide decks in this project.'}</p></div>
        </div>
        ${hasVideos ? `<div class="reading-tab-panel" id="panel-video" ${state.leftTab === 'video' ? '' : 'hidden'}>
          <div class="video-picker-row">
            <label>Video <select id="video-picker" aria-label="YouTube video"></select></label>
            <button type="button" id="video-add-youtube-btn" class="mini-btn" title="Add a YouTube video to this project">＋ Add YouTube</button>
          </div>
          <div class="video-wrap" id="video-wrap"><p class="reading-note">Open the Video tab to watch.</p></div>
        </div>` : ''}
        <div class="reading-tab-panel" id="panel-preview" ${state.leftTab === 'preview' ? '' : 'hidden'}>
          <div class="picker-row picker-row-paper" id="preview-picker-row">
            <label>Note <select id="preview-note-picker" aria-label="Note to preview"></select></label>
            <button type="button" id="preview-export-btn" class="mini-btn" title="Download the note being previewed">Export</button>
          </div>
          <div class="reading-scroll" id="left-preview-scroll"><div class="md-preview" id="left-md-preview"></div></div>
        </div>
      </div>`;
    $$('#reading-tabs [data-left-tab]', pane).forEach((btn) => {
      btn.addEventListener('click', () => setLeftTab(btn.dataset.leftTab));
    });
    syncDeckPicker();
    $('#deck-picker', pane).addEventListener('change', (e) => {
      if (e.target.value) ensureDeckLoaded(e.target.value);
    });
    const deckAddBtn = $('#deck-add-material-btn', pane);
    if (deckAddBtn) deckAddBtn.addEventListener('click', promptAddMaterial);
    syncPdfPicker();
    const pdfPicker = $('#pdf-picker', pane);
    if (pdfPicker) {
      pdfPicker.addEventListener('change', (e) => {
        ensurePdfSourceLoaded(e.target.value === 'book' ? PAGE_ANCHOR_SOURCE_BOOK : e.target.value);
      });
    }
    const pdfAddBtn = $('#pdf-add-material-btn', pane);
    if (pdfAddBtn) pdfAddBtn.addEventListener('click', promptAddMaterial);
    syncVideoPicker();
    const videoPicker = $('#video-picker', pane);
    if (videoPicker) {
      videoPicker.addEventListener('change', (e) => {
        if (e.target.value) ensureVideoLoaded(e.target.value);
      });
    }
    const videoAddBtn = $('#video-add-youtube-btn', pane);
    if (videoAddBtn) videoAddBtn.addEventListener('click', () => promptAddYoutube());
    syncPreviewNotePicker();
    $('#preview-note-picker', pane).addEventListener('change', (e) => {
      state.previewNoteName = e.target.value || null;
      renderLeftPreview();
    });
    $('#preview-export-btn', pane).addEventListener('click', exportPreviewedNote);
    bindZoomControls(pane);
    bindAnnotTools(pane);
    // No book to load without a PDF main source — the PDF panel already
    // shows the "no reader yet" note.
    if (hasPdfSource) await loadPdf(fileUrl, sourceUrl);
    applyLeftTab();
    syncFloatChrome('reading');
    return;
  }
  if (kind === 'video') {
    const yt = sourceUrl ? youtubeEmbedUrl(sourceUrl) : null;
    if (yt) {
      pane.innerHTML = `<div class="video-wrap"><iframe src="${esc(yt)}" title="YouTube video"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
        allowfullscreen></iframe></div>`;
    } else {
      pane.innerHTML = `<div class="video-wrap"><video controls preload="metadata"
        src="${esc(fileUrl)}"></video></div>`;
    }
  } else if (kind === 'slides') {
    const embed = sourceUrl ? slidesEmbedUrl(sourceUrl) : fileUrl;
    pane.innerHTML = `
      <div class="picker-row picker-row-dark" id="slides-zoom-row">
        ${zoomControlsHtml('slides')}
        <span class="zoom-hint">Google Slides embed — zoom is a visual scale</span>
      </div>
      <div class="slides-wrap" id="slides-wrap"><iframe src="${esc(embed)}" title="Slides"
      allowfullscreen></iframe></div>`;
    bindZoomControls(pane);
    applySlidesZoom();
  } else if (kind === 'ppt') {
    pane.innerHTML = `
      <div class="ppt-card">
        <h2>PowerPoint file</h2>
        <p class="file-name">${esc(p.file || p.sourceName || p.title || 'presentation')}</p>
        <p>Preview isn't available in v1 — download to open in PowerPoint / Keynote.</p>
        <a href="${esc(fileUrl)}" download><button class="primary" type="button">Download</button></a>
      </div>`;
  } else {
    pane.innerHTML = `<p class="reading-note">This project kind has no reader yet.
      <a href="${esc(fileUrl)}">Download the source file</a>.</p>`;
  }
  // Non-tabbed kinds have no tab bar for the ⧉ button: it sits at the
  // pane's top-right corner instead.
  if (!$('#reading-tabs', pane)) {
    const corner = makePopoutButton('reading');
    corner.classList.add('popout-corner-btn');
    pane.appendChild(corner);
  }
  syncFloatChrome('reading');
}

/* The deck for the chapter the reader is on (the Slides tab default), or
   the first deck with a file when the chapter has none. */
function defaultDeckId() {
  const ch = activeOutlineChapter();
  const byChapter = ch ? deckForChapter(ch.title) : null;
  if (byChapter && byChapter.hasFile !== false) return byChapter.id;
  // A subsection (or a chapter with no deck of its own) has no deck: use
  // the chapter containing the current book page instead of falling through
  // to the first deck.
  const pageChapter = state.pdfDoc ? chapterForPage(currentPdfPage()) : null;
  const byPage = pageChapter ? deckForChapter(pageChapter.title) : null;
  if (byPage && byPage.hasFile !== false) return byPage.id;
  const first = (state.materials || []).find((m) => m.hasFile !== false);
  return first ? first.id : null;
}

/* Fill the deck picker; select the current chapter's deck (or the deck
   already open). Called on pane render and on chapter change. */
function syncDeckPicker() {
  const sel = $('#deck-picker', view);
  if (!sel) return;
  const current = state.deckMaterialId || defaultDeckId();
  sel.innerHTML = (state.materials || [])
    .filter((m) => String(m.kind || '').toLowerCase() !== 'video')
    .map((m) => (
    `<option value="${esc(m.id)}"${m.hasFile ? '' : ' disabled'}${m.id === current ? ' selected' : ''}>${esc(m.label || m.id)}${m.hasFile ? '' : ' — download only'}</option>`
  )).join('');
}

/* Fill the PDF picker (Book + extra PDF materials); the row shows only
   when the project has extra PDFs — a single-book project looks exactly
   as before. Called on pane render, on source change and after a material
   is added. */
function syncPdfPicker() {
  const row = $('#pdf-picker-row', view);
  const sel = $('#pdf-picker', view);
  if (!row || !sel) return;
  const extras = pdfMaterialsList();
  row.hidden = extras.length === 0;
  if (extras.length === 0) return;
  const current = state.pdfSourceId || PAGE_ANCHOR_SOURCE_BOOK;
  sel.innerHTML = `<option value="book"${current === PAGE_ANCHOR_SOURCE_BOOK ? ' selected' : ''}>Book (PDF)</option>`
    + extras.map((m) => `<option value="${esc(m.id)}"${m.id === current ? ' selected' : ''}>${esc(m.label || m.id)}</option>`).join('');
}

/* Add a material to this project: a PDF, Word or PowerPoint file. The
   file picker opens from the ＋ button in a picker row; the server stores
   it (Word/PowerPoint convert lazily) and the pickers refresh. */
function promptAddMaterial() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.pdf,.docx,.doc,.pptx,.ppt';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    await addMaterialFile(file);
  });
  input.click();
}

async function addMaterialFile(file) {
  const form = new FormData();
  form.append('file', file);
  try {
    const created = await api(`/api/projects/${encodeURIComponent(state.project.slug)}/materials`, { method: 'POST', body: form });
    const materials = await apiGet(`/api/projects/${encodeURIComponent(state.project.slug)}/materials`);
    state.materials = Array.isArray(materials) ? materials : [];
    syncDeckPicker();
    syncPdfPicker();
    setSaveStatus(`Added “${created?.label || file.name}” — open it from the picker.`);
  } catch (err) {
    setSaveStatus(err.message, 'error');
  }
}

/* ---------------- YouTube video materials ---------------- */

// The project's YouTube video materials (kind 'video'), in project order.
function videoMaterialsList() {
  return (state.materials || []).filter((m) => String(m.kind || '').toLowerCase() === 'video');
}

function defaultVideoId() {
  const first = videoMaterialsList()[0];
  return first ? first.id : null;
}

/* Fill the Video tab picker; select the video currently shown. */
function syncVideoPicker() {
  const sel = $('#video-picker', view);
  if (!sel) return;
  const current = state.videoMaterialId || defaultVideoId();
  sel.innerHTML = videoMaterialsList().map((m) => (
    `<option value="${esc(m.id)}"${m.id === current ? ' selected' : ''}>${esc(m.label || m.id)}</option>`
  )).join('');
}

/* The stored playback position in seconds for a video material, or 0. */
function videoStoredSeconds(materialId) {
  return videoPositionFor(state.readingPosition, materialId) ?? 0;
}

/* Record the current video's playback position — only once it has
   actually played in this session (see state.videoHasPlayed): opening a
   video at its stored position and leaving without pressing play must
   not overwrite that position with 0. Cheap and idempotent — only
   writes when the store actually changed. */
function saveVideoPosition() {
  if (!state.project || !state.videoPlayer || !state.videoMaterialId) return;
  if (!state.videoHasPlayed) return;
  let seconds = 0;
  try { seconds = Math.floor(state.videoPlayer.getCurrentTime() || 0); } catch { return; }
  const next = recordVideoPosition(state.readingPosition, {
    sourceId: state.videoMaterialId,
    seconds: seconds >= 1 ? seconds : null,
  });
  const prevJson = JSON.stringify(state.readingPosition);
  state.readingPosition = next;
  if (JSON.stringify(next) === prevJson) return;
  try {
    window.localStorage.setItem(readingPositionKey(), JSON.stringify(next));
  } catch { /* Storage unavailable — the position simply does not persist. */ }
}

/* Drop a video's stored position so the next open starts from the
   beginning (a finished video). */
function clearVideoPosition(materialId) {
  if (!materialId) return;
  const next = recordVideoPosition(state.readingPosition, { sourceId: materialId, seconds: null });
  const prevJson = JSON.stringify(state.readingPosition);
  state.readingPosition = next;
  if (JSON.stringify(next) === prevJson) return;
  try {
    window.localStorage.setItem(readingPositionKey(), JSON.stringify(next));
  } catch { /* ignore */ }
}

/* YT player state changes: PLAYING starts the 5s position poll, PAUSED
   stops it and saves once, ENDED stops it and clears the stored
   position so the next open starts from the beginning. */
function handleVideoStateChange(playerState) {
  if (playerState === YT_PLAYER_STATES.PLAYING) {
    state.videoHasPlayed = true;
    if (!state.videoSaveTimer) {
      state.videoSaveTimer = window.setInterval(saveVideoPosition, VIDEO_POSITION_SAVE_MS);
    }
    return;
  }
  if (state.videoSaveTimer) {
    window.clearInterval(state.videoSaveTimer);
    state.videoSaveTimer = null;
  }
  if (playerState === YT_PLAYER_STATES.PAUSED) saveVideoPosition();
  if (playerState === YT_PLAYER_STATES.ENDED) {
    clearVideoPosition(state.videoMaterialId);
    // The video is done — a later bank (e.g. switching videos) must not
    // re-save the end time it just cleared.
    state.videoHasPlayed = false;
  }
}

/* Show a video material in the Video tab: reuse the session player when
   it already shows this video, else load it (resuming from its stored
   position). A load in flight for the same video is awaited, not
   restarted. When the IFrame API cannot load, the video still plays via
   a plain embed iframe starting at the stored position — only position
   saving needs the API. */
async function ensureVideoLoaded(materialId) {
  // A video deleted from Manage while the reader still names it (a
  // stored position, or the tab it was on) falls back to the first
  // remaining video instead of showing nothing.
  materialId = resolveVideoId(materialId, videoMaterialsList().map((m) => m.id));
  if (!materialId) return;
  const mat = videoMaterialsList().find((m) => String(m.id) === String(materialId));
  // The player is keyed by YouTube video id, the caller by material id —
  // compare the two through the material, or the player is reloaded on
  // every return to the Video tab (restarting it from the stored
  // position and dropping unsaved progress).
  if (state.videoPlayer && mat && state.videoPlayerVideoId === mat.videoId) {
    syncVideoPicker();
    return;
  }
  if (state.videoLoadPromise && state.videoLoadPromise.materialId === materialId) {
    await state.videoLoadPromise.promise;
    return;
  }
  state.videoLoadPromise = { materialId, promise: loadVideo(materialId) };
  try {
    await state.videoLoadPromise.promise;
  } finally {
    if (state.videoLoadPromise?.materialId === materialId) state.videoLoadPromise = null;
  }
}

async function loadVideo(materialId) {
  const wrap = $('#video-wrap', view);
  if (!wrap || !materialId) return;
  const mat = videoMaterialsList().find((m) => String(m.id) === String(materialId));
  if (!mat || !mat.videoId) return;
  // Switching videos: bank the old video's position first (it only
  // writes when that video actually played).
  saveVideoPosition();
  state.videoMaterialId = materialId;
  state.videoHasPlayed = false;
  // The video switch is the chapter panel's business too: the active
  // video row follows here, so the picker, restore and open paths all
  // stay in sync without a render call at each site.
  renderChapterPanel();
  markPositionEstablished(materialId);
  syncVideoPicker();
  // Persist the switch now (tab + video only — the seconds are saved by
  // saveVideoPosition): without this the store still names the old video
  // until the next pause/poll/unload, so a crash would reopen the wrong
  // video. Suppressed while a restore is in flight.
  saveReadingPosition();
  const startSeconds = videoStoredSeconds(materialId);
  if (state.videoPlayer) {
    state.videoPlayer.load(mat.videoId, startSeconds);
    state.videoPlayerVideoId = mat.videoId;
    return;
  }
  wrap.innerHTML = '<p class="reading-note">Loading video…</p>';
  let yt;
  try {
    yt = await ensureYoutubeApi();
  } catch {
    yt = null;
  }
  // The tab may have changed (or the reader closed) while the API loaded.
  if (state.videoMaterialId !== materialId || !document.contains(wrap)) return;
  if (!yt) {
    const src = youtubeEmbedUrlWithStart(mat.videoId, startSeconds);
    wrap.innerHTML = `<iframe src="${esc(src)}" title="${esc(mat.label || 'YouTube video')}"
      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
      allowfullscreen></iframe>`;
    return;
  }
  wrap.innerHTML = '<div id="video-player"></div>';
  const el = $('#video-player', wrap);
  if (!el) return;
  state.videoPlayer = createVideoPlayer({
    element: el,
    yt,
    videoId: mat.videoId,
    startSeconds,
    onStateChange: handleVideoStateChange,
  });
  state.videoPlayerVideoId = mat.videoId;
}

/* Add a YouTube video as a material: prompt for the URL, then for a
   title (prefilled with the video's real title from YouTube's oEmbed
   endpoint when it answers within 3s, else "YouTube video"). The server
   validates the URL and extracts the video id; a non-YouTube URL is
   rejected there and the error is shown in the status line. */
/* A playlist URL is `youtube.com/playlist?list=…` or a watch URL with
   a `list` param but no `v` param (same rule as the server) — a watch
   URL that names a video is a single video, not the playlist. */
function extractPlaylistId(rawUrl) {
  let s = String(rawUrl ?? '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (host !== 'youtube.com' && !host.endsWith('.youtube.com')
    && host !== 'youtube-nocookie.com' && !host.endsWith('.youtube-nocookie.com')) return null;
  const list = u.searchParams.get('list') || '';
  if (!/^PL[A-Za-z0-9_-]{10,}$/.test(list)) return null;
  const segments = u.pathname.split('/').filter(Boolean);
  if (segments[0] === 'playlist') return list;
  if (segments[0] === 'watch' && !u.searchParams.get('v')) return list;
  return null;
}

async function promptAddYoutube({ manage = false } = {}) {
  const url = window.prompt('YouTube video URL');
  if (url == null) return;
  const trimmed = String(url).trim();
  if (!trimmed) return;
  const notYoutube = () => {
    const msg = 'That is not a YouTube URL.';
    if (manage) { const el = $('#manage-material-status', view); if (el) el.textContent = msg; }
    else setSaveStatus(msg, 'error');
  };
  if (!/youtu\.?be/i.test(trimmed)) { notYoutube(); return; }
  // A playlist URL expands server-side and adds all its videos at
  // once, with real titles — no per-video title prompt.
  if (extractPlaylistId(trimmed)) {
    if (manage) await manageAddPlaylist(trimmed);
    else await addPlaylistMaterial(trimmed);
    return;
  }
  let title = 'YouTube video';
  try {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(trimmed)}&format=json`, { signal: ctrl.signal });
    window.clearTimeout(timer);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && typeof data.title === 'string' && data.title.trim()) title = data.title.trim();
    }
  } catch { /* offline / blocked — keep the default title */ }
  const label = window.prompt('Title', title);
  if (label == null) return;
  const finalLabel = String(label).trim() || title;
  if (manage) await manageAddYoutube(trimmed, finalLabel);
  else await addYoutubeMaterial(trimmed, finalLabel);
}

async function manageAddYoutube(url, label) {
  try {
    const created = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/materials`, 'POST', { url, label });
    await renderManagePage(state.project.slug);
    setManageStatus(`Added ${created?.label || label}.`);
  } catch (err) {
    const el = $('#manage-material-status', view);
    if (el) el.textContent = err.message;
  }
}

function playlistAddStatus(data) {
  const added = Array.isArray(data?.added) ? data.added.length : 0;
  const skipped = Array.isArray(data?.skipped) ? data.skipped.length : 0;
  const bits = [`Added ${added} video${added === 1 ? '' : 's'} from the playlist`];
  if (data?.truncated && typeof data?.total === 'number') bits[0] += ` (first ${added} of ${data.total})`;
  if (skipped) bits.push(`${skipped} already in the project`);
  return `${bits.join(' · ')}.`;
}

async function manageAddPlaylist(url) {
  try {
    const data = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/materials/playlist`, 'POST', { url });
    await renderManagePage(state.project.slug);
    setManageStatus(playlistAddStatus(data));
  } catch (err) {
    const el = $('#manage-material-status', view);
    if (el) el.textContent = err.message;
  }
}

async function addPlaylistMaterial(url) {
  try {
    const data = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/materials/playlist`, 'POST', { url });
    const materials = await apiGet(`/api/projects/${encodeURIComponent(state.project.slug)}/materials`);
    state.materials = Array.isArray(materials) ? materials : [];
    syncDeckPicker();
    syncPdfPicker();
    syncVideoPicker();
    setSaveStatus(`${playlistAddStatus(data)} Open them from the picker.`);
  } catch (err) {
    setSaveStatus(err.message, 'error');
  }
}

async function addYoutubeMaterial(url, label) {
  try {
    const created = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/materials`, 'POST', { url, label });
    const materials = await apiGet(`/api/projects/${encodeURIComponent(state.project.slug)}/materials`);
    state.materials = Array.isArray(materials) ? materials : [];
    syncDeckPicker();
    syncPdfPicker();
    syncVideoPicker();
    setSaveStatus(`Added “${created?.label || label}” — open it from the picker.`);
  } catch (err) {
    setSaveStatus(err.message, 'error');
  }
}

/* Switch the left (reading) tab. The deck loads lazily on first Slides
   open; the preview renders on open. The tab also drives activeSourceId
   (pdf/preview -> the book, slides -> the deck) so the chapter panel's
   source note and the AI context line follow it. */
function setLeftTab(tab) {
  if (!['pdf', 'slides', 'preview', 'video'].includes(tab)) return;
  // Leaving the Video tab: bank the video's position first (the save
  // below records the NEW tab, so it would never see the old video).
  if (state.leftTab === 'video' && tab !== 'video') saveVideoPosition();
  state.leftTab = tab;
  state.activeSourceId = tab === 'slides'
    ? state.deckMaterialId
    : (tab === 'video'
      ? state.videoMaterialId
      : (tab === 'pdf' && state.pdfSourceId && state.pdfSourceId !== PAGE_ANCHOR_SOURCE_BOOK ? state.pdfSourceId : null));
  applyLeftTab();
  renderChapterPanel();
  updateAiContext();
  // The tab switch itself is a position change even when no scroll event
  // fires (e.g. returning to a tab whose container never moved).
  saveReadingPosition();
}

function applyLeftTab() {
  $$('#reading-tabs [data-left-tab]', view).forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.leftTab === state.leftTab);
  });
  const panels = { pdf: '#panel-pdf', slides: '#panel-slides', preview: '#panel-preview', video: '#panel-video' };
  Object.entries(panels).forEach(([tab, sel]) => {
    const el = $(sel, view);
    if (el) el.hidden = tab !== state.leftTab;
  });
  if (state.leftTab === 'pdf') {
    measurePdfPages();
    if (state.pdfContainer) scheduleRefit(state.pdfContainer, 60);
  }
  if (state.leftTab === 'slides') {
    const want = defaultDeckId();
    // The deck follows the chapter: a chapter clicked while the PDF tab was
    // open re-resolves the deck when the Slides tab opens — an already-
    // loaded deck is NOT kept just because it is loaded. A deck chosen
    // while viewing the current chapter (including a manual picker choice)
    // stays until the chapter changes.
    if (want && want !== state.deckMaterialId && state.activeChapter !== (state.deckChapter ?? null)) {
      ensureDeckLoaded(want);
    } else {
      ensureDeckLoaded(state.deckMaterialId || want);
    }
    measureDeckPages();
    if (state.deckContainer) scheduleRefit(state.deckContainer, 60);
  }
  if (state.leftTab === 'preview') {
    syncPreviewNotePicker();
    renderLeftPreview({ follow: true });
  }
  if (state.leftTab === 'video') {
    ensureVideoLoaded(state.videoMaterialId || defaultVideoId());
  }
  updateZoomLabels();
}

/* ---------------- zoom ---------------- */

// Compact zoom controls (same "no big buttons" direction as the rest of
// this round): − / % / + / Fit on one slim row per viewer. PDF pages
// re-render at the zoom scale — never a CSS stretch of a rendered canvas
// (see mountPdfViewer). Zoom is a multiplier on the width-fitting scale:
// 1 = fit width, 1.25 = 125%, and so on. Per source, per session.
function zoomControlsHtml(key) {
  return `
    <span class="zoom-controls" data-zoom-key="${key}">
      <button type="button" class="zoom-btn" data-zoom-out title="Zoom out (Ctrl+-)">−</button>
      <button type="button" class="zoom-pct" data-zoom-pct title="Zoom — click to fit width">${zoomPercent(state.zoom[key] ?? 1)}%</button>
      <button type="button" class="zoom-btn" data-zoom-in title="Zoom in (Ctrl++)">+</button>
      <button type="button" class="zoom-btn zoom-fit" data-zoom-fit title="Fit width (Ctrl+0)">Fit</button>
    </span>`;
}

/* One delegated click handler per reading pane covers every zoom row in
   it (PDF row, deck row, Slides row). */
function bindZoomControls(root) {
  if (!root || root.dataset.zoomBound) return;
  root.dataset.zoomBound = '1';
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-zoom-in], [data-zoom-out], [data-zoom-fit], [data-zoom-pct]');
    if (!btn) return;
    const wrap = btn.closest('[data-zoom-key]');
    if (!wrap) return;
    const key = wrap.dataset.zoomKey;
    if (btn.hasAttribute('data-zoom-in')) setZoom(key, zoomStep(state.zoom[key], 1), { immediate: true });
    else if (btn.hasAttribute('data-zoom-out')) setZoom(key, zoomStep(state.zoom[key], -1), { immediate: true });
    else setZoom(key, 1, { immediate: true }); // Fit, or the % label — both reset to fit width
  });
}

function updateZoomLabels() {
  $$('[data-zoom-pct]', view).forEach((el) => {
    const key = el.closest('[data-zoom-key]')?.dataset.zoomKey;
    if (key) el.textContent = `${zoomPercent(state.zoom[key] ?? 1)}%`;
  });
}

/* Which viewer the zoom shortcuts / wheel act on right now: the active
   left tab for PDF projects, the Slides embed for slides projects. The
   Preview tab has nothing to zoom. */
function activeZoomKey() {
  if (String(state.project?.kind || '').toLowerCase() === 'slides') return 'slides';
  if (String(state.project?.kind || '').toLowerCase() !== 'pdf') return null;
  if (state.leftTab === 'pdf') return 'pdf';
  if (state.leftTab === 'slides') return 'deck';
  return null;
}

function setZoom(key, value, { immediate = false } = {}) {
  if (!['pdf', 'deck', 'slides'].includes(key)) return;
  state.zoom[key] = clampZoom(value);
  updateZoomLabels();
  if (key === 'slides') {
    applySlidesZoom();
    return;
  }
  const container = key === 'deck' ? state.deckContainer : state.pdfContainer;
  if (container) scheduleRefit(container, immediate ? 0 : 120);
}

/* Google Slides embed (kind 'slides'): there is no re-renderable document,
   so zoom is a visual scale on the iframe — the iframe's layout size
   shrinks to 1/zoom and a transform scales it back up, so the content
   renders larger inside the same wrapper. Honest limit: the embed keeps
   its own internal resolution; this is not a true re-render like the
   pdf.js viewers. */
function applySlidesZoom() {
  const wrap = $('#slides-wrap', view);
  if (!wrap) return;
  const iframe = $('iframe', wrap);
  if (!iframe) return;
  const z = state.zoom.slides ?? 1;
  if (z === 1) {
    iframe.style.width = '';
    iframe.style.height = '';
    iframe.style.transform = '';
    return;
  }
  iframe.style.width = `${100 / z}%`;
  iframe.style.height = `${100 / z}%`;
  iframe.style.transform = `scale(${z})`;
  iframe.style.transformOrigin = '0 0';
}

// A pane-width change re-fits the PDF viewers at the new width (resize
// drag, layout switch, tab return). Debounced, and a no-op when the width
// (and therefore the scale) has not moved — the ResizeObserver also fires
// on mount, so the guard matters.
const pdfResizeObserver = new ResizeObserver((entries) => {
  entries.forEach((entry) => scheduleRefit(entry.target, 120));
});

const refitTimers = new WeakMap();
function scheduleRefit(container, delay = 120) {
  if (!container) return;
  const prev = refitTimers.get(container);
  if (prev) clearTimeout(prev);
  refitTimers.set(container, setTimeout(() => {
    refitTimers.delete(container);
    refitPdfViewer(container);
  }, delay));
}

function pdfScrollAnchor(container, zoomKey) {
  const pages = zoomKey === 'deck' ? state.deckPages : state.pdfPages;
  const mount = container._pdfMount;
  const pageH = mount?.pageH || 1;
  let page = 1;
  const y = container.scrollTop + 80;
  for (const pg of pages) {
    if (pg.top <= y) page = pg.num;
    else break;
  }
  const pg = pages.find((p) => p.num === page);
  const fraction = pg ? Math.min(1, Math.max(0, (container.scrollTop - pg.top) / pageH)) : 0;
  return { page, fraction };
}

// Refit one viewer, serialized per container so rapid drags cannot
// interleave two re-mounts of the same element.
function refitPdfViewer(container) {
  const prev = container._pdfRefit || Promise.resolve();
  const next = prev.then(() => refitPdfViewerInner(container)).catch(() => {});
  container._pdfRefit = next;
  return next;
}

async function refitPdfViewerInner(container) {
  const mount = container._pdfMount;
  if (!mount || !container.isConnected) return;
  if (!container.getClientRects().length) return; // hidden tab — nothing to fit
  const newWidth = container.clientWidth;
  const newScale = fitScale(Math.max(200, newWidth - 32), mount.pageWpt)
    * (state.zoom[mount.zoomKey] ?? 1);
  if (Math.abs(newWidth - mount.width) <= 4 && Math.abs(newScale - mount.scale) < 0.01) return;
  const anchor = pdfScrollAnchor(container, mount.zoomKey);
  await mountPdfViewer(container, mount.pdf, {
    measure: mount.measure, onScroll: mount.onScroll, zoomKey: mount.zoomKey,
    sourceId: mount.sourceId,
  });
  // mountPdfViewer re-measures; restore the anchored page + fraction.
  const pages = mount.zoomKey === 'deck' ? state.deckPages : state.pdfPages;
  const pg = pages.find((p) => p.num === anchor.page);
  const pageH = container._pdfMount?.pageH || mount.pageH;
  if (pg) container.scrollTop = Math.max(0, pg.top - 8 + anchor.fraction * pageH);
}

/* ---------------- PDF annotations ---------------- */

// Highlight (drag a rectangle) + note pin (click to drop a pin with
// text). No freehand in this round. Stored per project in annotations.json
// (see src/annotations.js + src/server.js), rendered as an overlay layer
// on the pdf.js page holders — never baked into the PDF file. Coordinates
// are normalized (0..1 of the page box), so highlights and pins survive
// pane resizes, refits and zooms. Deck slides are PDFs too, so the same
// mechanism applies there (source = the deck material id); the Google
// Slides iframe cannot be annotated and gets no tools.
const ANNOT_COLORS = ['yellow', 'green', 'pink', 'blue'];
const ANNOT_COLOR_HEX = { yellow: '#eab308', green: '#16a34a', pink: '#db2777', blue: '#2563eb' };
let annotDrag = null; // in-flight highlight drag {container, holder, sourceId, page, startX, startY, rect, ghost}

async function loadAnnotations() {
  try {
    const data = await apiGet(`/api/projects/${encodeURIComponent(state.project.slug)}/annotations`);
    state.annotations = Array.isArray(data?.annotations) ? data.annotations : [];
  } catch {
    state.annotations = [];
  }
}

async function createAnnotation(fields) {
  const res = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/annotations`, 'POST', fields);
  if (res?.annotation) {
    state.annotations.push(res.annotation);
    refreshAnnotOverlays();
    return res.annotation;
  }
  return null;
}

async function updateAnnotation(id, patch) {
  const res = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/annotations/${encodeURIComponent(id)}`, 'PUT', patch);
  if (res?.annotation) {
    const i = state.annotations.findIndex((a) => a.id === id);
    if (i !== -1) state.annotations[i] = res.annotation;
    refreshAnnotOverlays();
    return res.annotation;
  }
  return null;
}

async function deleteAnnotation(id) {
  // No body: apiJson would send JSON 'null', which Express's strict JSON
  // parser rejects with 400.
  await api(`/api/projects/${encodeURIComponent(state.project.slug)}/annotations/${encodeURIComponent(id)}`, { method: 'DELETE' });
  state.annotations = state.annotations.filter((a) => a.id !== id);
  if (state.selectedAnnotationId === id) closeAnnotEditor();
  refreshAnnotOverlays();
}

/* Compact annotation tools (same "no big buttons" direction as the rest
   of this round): Highlight / Note / Erase toggles + a color dot that
   cycles the highlight color. One group per PDF viewer row (book + deck);
   both reflect the same tool state. */
function annotToolsHtml() {
  return `
    <span class="annot-tools">
      <button type="button" class="zoom-btn annot-tool-btn" data-annot-tool="highlight" title="Highlight — drag a rectangle on the page">🖍</button>
      <button type="button" class="zoom-btn annot-tool-btn" data-annot-tool="note" title="Note pin — click to drop a pin with text">📍</button>
      <button type="button" class="zoom-btn annot-tool-btn" data-annot-tool="erase" title="Erase — click an annotation to delete it">⌫</button>
      <button type="button" class="annot-color-dot" data-annot-color title="Highlight color — click to cycle">●</button>
    </span>`;
}

function bindAnnotTools(root) {
  if (!root || root.dataset.annotBound) return;
  root.dataset.annotBound = '1';
  root.addEventListener('click', (e) => {
    const toolBtn = e.target.closest('[data-annot-tool]');
    if (toolBtn) {
      const tool = toolBtn.dataset.annotTool;
      setAnnotTool(state.annotTool === tool ? null : tool);
      return;
    }
    if (e.target.closest('[data-annot-color]')) cycleAnnotColor();
  });
}

function syncAnnotTools() {
  $$('[data-annot-tool]', view).forEach((b) => {
    b.classList.toggle('active', b.dataset.annotTool === state.annotTool);
  });
  $$('[data-annot-color]', view).forEach((b) => {
    b.style.color = ANNOT_COLOR_HEX[state.annotColor] || ANNOT_COLOR_HEX.yellow;
    b.title = `Highlight color: ${state.annotColor} — click to cycle`;
  });
}

function setAnnotTool(tool) {
  state.annotTool = tool || null;
  closeAnnotEditor();
  refreshAnnotOverlays();
}

function cycleAnnotColor() {
  const i = ANNOT_COLORS.indexOf(state.annotColor);
  state.annotColor = ANNOT_COLORS[(i + 1) % ANNOT_COLORS.length];
  syncAnnotTools();
}

/* Rebuild the overlay layers of one viewer from state.annotations.
   Each .pdf-page holder gets one .annot-layer (created once, kept across
   re-renders); the layer's children are rebuilt from the annotations for
   that source + page. The layer only takes pointer events while a tool
   is active — otherwise clicks pass through to the page and only the
   pins (pointer-events auto) stay clickable. */
function renderAnnotOverlays(container) {
  const mount = container._pdfMount;
  if (!mount) return;
  const sourceId = mount.sourceId || 'book';
  const byPage = new Map();
  for (const a of state.annotations) {
    if (a.source !== sourceId) continue;
    if (!byPage.has(a.page)) byPage.set(a.page, []);
    byPage.get(a.page).push(a);
  }
  container.querySelectorAll('.pdf-page').forEach((holder) => {
    const page = Number(holder.dataset.page);
    let layer = holder.querySelector('.annot-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'annot-layer';
      holder.appendChild(layer);
      layer.addEventListener('pointerdown', (e) => onAnnotLayerPointerDown(e, container, layer));
      layer.addEventListener('click', (e) => onAnnotLayerClick(e, container, layer));
    }
    layer.innerHTML = '';
    layer.classList.toggle('annot-tool-active', !!state.annotTool);
    layer.dataset.tool = state.annotTool || '';
    for (const a of byPage.get(page) || []) {
      if (a.type === 'highlight') {
        const el = document.createElement('div');
        el.className = 'annot-highlight';
        el.dataset.annotId = a.id;
        el.dataset.color = a.color || 'yellow';
        el.style.left = `${a.rect.x * 100}%`;
        el.style.top = `${a.rect.y * 100}%`;
        el.style.width = `${a.rect.w * 100}%`;
        el.style.height = `${a.rect.h * 100}%`;
        layer.appendChild(el);
      } else {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'annot-pin';
        el.dataset.annotId = a.id;
        el.dataset.color = a.color || 'yellow';
        el.style.left = `${a.rect.x * 100}%`;
        el.style.top = `${a.rect.y * 100}%`;
        el.title = a.text ? a.text : 'Note — click to edit';
        el.setAttribute('aria-label', a.text ? `Note: ${a.text}` : 'Note pin');
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          openAnnotEditor(a);
        });
        layer.appendChild(el);
      }
    }
  });
  repositionAnnotEditor();
}

function refreshAnnotOverlays() {
  if (state.pdfContainer) renderAnnotOverlays(state.pdfContainer);
  if (state.deckContainer) renderAnnotOverlays(state.deckContainer);
  syncAnnotTools();
}

/* Highlight drag: pointerdown starts it on the layer (only while the
   highlight tool is active); a document-level move/up pair tracks it so
   the drag survives leaving the page. A drag under 6px in either
   dimension is an accidental click, not a highlight. */
function onAnnotLayerPointerDown(e, container, layer) {
  if (state.annotTool !== 'highlight') return;
  const holder = layer.closest('.pdf-page');
  if (!holder) return;
  e.preventDefault();
  const r = holder.getBoundingClientRect();
  const startX = (e.clientX - r.left) / r.width;
  const startY = (e.clientY - r.top) / r.height;
  const ghost = document.createElement('div');
  ghost.className = 'annot-highlight annot-ghost';
  ghost.dataset.color = state.annotColor;
  layer.appendChild(ghost);
  annotDrag = {
    container, layer, holder,
    sourceId: container._pdfMount?.sourceId || 'book',
    page: Number(holder.dataset.page), startX, startY, rect: null, ghost,
  };
  const move = (ev) => {
    if (!annotDrag) return;
    const hr = annotDrag.holder.getBoundingClientRect();
    const cx = Math.min(1, Math.max(0, (ev.clientX - hr.left) / hr.width));
    const cy = Math.min(1, Math.max(0, (ev.clientY - hr.top) / hr.height));
    const x = Math.min(annotDrag.startX, cx);
    const y = Math.min(annotDrag.startY, cy);
    const w = Math.abs(cx - annotDrag.startX);
    const h = Math.abs(cy - annotDrag.startY);
    annotDrag.rect = { x, y, w, h };
    Object.assign(annotDrag.ghost.style, {
      left: `${x * 100}%`, top: `${y * 100}%`,
      width: `${w * 100}%`, height: `${h * 100}%`,
    });
  };
  const up = async (ev) => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    const d = annotDrag;
    annotDrag = null;
    if (!d) return;
    move(ev);
    const rect = d.rect || { x: d.startX, y: d.startY, w: 0, h: 0 };
    const hr = d.holder.getBoundingClientRect();
    d.ghost.remove();
    if (rect.w * hr.width < 6 || rect.h * hr.height < 6) return;
    try {
      await createAnnotation({
        source: d.sourceId, page: d.page, type: 'highlight',
        rect, color: state.annotColor,
      });
    } catch (err) {
      window.alert(`Could not save the highlight: ${err.message}`);
    }
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

/* Layer click: note tool drops a pin (and opens its editor); erase deletes
   the annotation under the cursor; with no tool the layer never receives
   the click (pins handle their own clicks). */
async function onAnnotLayerClick(e, container, layer) {
  const holder = layer.closest('.pdf-page');
  if (!holder) return;
  const tool = state.annotTool;
  if (tool === 'erase') {
    const el = e.target.closest('[data-annot-id]');
    if (!el) return;
    try {
      await deleteAnnotation(el.dataset.annotId);
    } catch (err) {
      window.alert(`Could not delete the annotation: ${err.message}`);
    }
    return;
  }
  if (tool !== 'note') return;
  const r = holder.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  try {
    const a = await createAnnotation({
      source: container._pdfMount?.sourceId || 'book',
      page: Number(holder.dataset.page), type: 'note',
      rect: { x, y, w: 0, h: 0 }, color: state.annotColor, text: '',
    });
    if (a) openAnnotEditor(a);
  } catch (err) {
    window.alert(`Could not save the note: ${err.message}`);
  }
}

/* The pin editor: a small popover positioned over the pin, inside the
   scroll container so it scrolls with the page. It is NOT a child of the
   overlay layer, so overlay re-renders (refit, tool change) never destroy
   it — it is repositioned instead. */
function openAnnotEditor(annotation) {
  closeAnnotEditor();
  state.selectedAnnotationId = annotation.id;
  const container = annotation.source === 'book' ? state.pdfContainer : state.deckContainer;
  if (!container) return;
  const holder = container.querySelector(`.pdf-page[data-page="${annotation.page}"]`);
  if (!holder) return;
  const editor = document.createElement('div');
  editor.className = 'annot-editor';
  editor.dataset.annotId = annotation.id;
  const ta = document.createElement('textarea');
  ta.value = annotation.text || '';
  ta.placeholder = 'Note…';
  ta.rows = 3;
  ta.setAttribute('aria-label', 'Note text');
  const row = document.createElement('div');
  row.className = 'annot-editor-row';
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'mini-btn';
  save.textContent = 'Save';
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'mini-btn annot-del';
  del.textContent = 'Delete';
  row.append(save, del);
  editor.append(ta, row);
  editor.addEventListener('pointerdown', (e) => e.stopPropagation());
  save.addEventListener('click', async () => {
    try {
      await updateAnnotation(annotation.id, { text: ta.value });
      closeAnnotEditor();
    } catch (err) {
      window.alert(`Could not save the note: ${err.message}`);
    }
  });
  del.addEventListener('click', async () => {
    try {
      await deleteAnnotation(annotation.id);
    } catch (err) {
      window.alert(`Could not delete the note: ${err.message}`);
    }
  });
  container.appendChild(editor);
  positionAnnotEditor(editor, annotation, holder, container);
  ta.focus();
}

function positionAnnotEditor(editor, annotation, holder, container) {
  const hr = holder.getBoundingClientRect();
  const cr = container.getBoundingClientRect();
  const x = hr.left - cr.left + container.scrollLeft + annotation.rect.x * hr.width;
  const y = hr.top - cr.top + container.scrollTop + annotation.rect.y * hr.height;
  const w = Math.min(240, container.clientWidth - 16);
  editor.style.width = `${w}px`;
  editor.style.left = `${Math.min(Math.max(8, x - 12), Math.max(8, container.clientWidth - w - 8))}px`;
  editor.style.top = `${y + 16}px`;
}

function repositionAnnotEditor() {
  const editor = $('.annot-editor', view);
  if (!editor) return;
  const a = state.annotations.find((x) => x.id === state.selectedAnnotationId);
  if (!a) { closeAnnotEditor(); return; }
  const container = a.source === 'book' ? state.pdfContainer : state.deckContainer;
  if (!container) { closeAnnotEditor(); return; }
  const holder = container.querySelector(`.pdf-page[data-page="${a.page}"]`);
  if (!holder) { closeAnnotEditor(); return; }
  if (editor.parentElement !== container) container.appendChild(editor);
  positionAnnotEditor(editor, a, holder, container);
}

function closeAnnotEditor() {
  state.selectedAnnotationId = null;
  const editor = $('.annot-editor', view);
  if (editor) editor.remove();
}

/* The page the user is reading, as a page-anchor {sourceId, page}:
   the book PDF's current page, the deck's current slide, or (Preview tab)
   the active chapter's start page. Null when the project has no pages
   (video / slides / ppt kinds) or no chapter is active. */
function currentReadingPage() {
  if (String(state.project?.kind || '').toLowerCase() !== 'pdf') return null;
  // The Video tab has no page — its position is seconds in the store,
  // saved by saveVideoPosition, not here.
  if (state.leftTab === 'video') return null;
  if (state.leftTab === 'slides') {
    if (!state.deckMaterialId) return null;
    return { sourceId: state.deckMaterialId, page: currentDeckPage() };
  }
  if (state.leftTab === 'preview') {
    const ch = activeOutlineChapter();
    if (!ch || ch.page == null) return null;
    return { sourceId: PAGE_ANCHOR_SOURCE_BOOK, page: ch.page };
  }
  if (!state.pdfDoc) return null; // the book has not loaded yet
  return { sourceId: state.pdfSourceId || PAGE_ANCHOR_SOURCE_BOOK, page: currentPdfPage() };
}

/* Jump the LEFT pane to an anchored page/slide (chip click). Resolves the
   anchor's source — book, deck, or any extra PDF material — switches to
   the right tab, loads the material when needed, and scrolls there. A
   missing or unreadable source reports instead of failing silently. */
async function jumpToAnchor(sourceId, page) {
  if (String(state.project?.kind || '').toLowerCase() !== 'pdf') return;
  const target = resolveAnchorTarget(sourceId);
  if (target.target === 'book') {
    setLeftTab('pdf');
    await ensurePdfSourceLoaded(PAGE_ANCHOR_SOURCE_BOOK);
    scrollBookToPage(page);
    return;
  }
  if (target.target === 'material' && target.kind === 'slides') {
    setLeftTab('slides');
    await ensureDeckLoaded(target.id);
    if (!state.deckDoc || state.deckMaterialId !== target.id) {
      setSaveStatus('Can’t open that deck — its file is not in this project.', 'error');
      return;
    }
    scrollDeckToPage(page);
    return;
  }
  if (target.target === 'material' && target.kind === 'pdf') {
    setLeftTab('pdf');
    await ensurePdfSourceLoaded(target.id);
    if (!state.pdfDoc || state.pdfSourceId !== target.id) {
      setSaveStatus('Can’t open that document — its file is not in this project.', 'error');
      return;
    }
    scrollBookToPage(page);
    return;
  }
  setSaveStatus(`Can’t jump — “${sourceId}” is not in this project.`, 'error');
}

/* Scroll the book container to a page, with the same scroll-spy
   suppression as a chapter click (see setActiveChapter). Restores pass
   behavior 'auto' — the reader should land, not watch a flight. */
function scrollBookToPage(page, { behavior = 'smooth' } = {}) {
  const container = state.pdfContainer;
  if (!container) return;
  measurePdfPages();
  const pg = state.pdfPages.find((p) => p.num === page);
  if (!pg) return;
  const top = Math.max(0, pg.top - 8);
  state.suppressSpyUntil = Date.now() + 3000;
  state.suppressSpyPage = page;
  state.suppressSpyTop = top;
  container.scrollTo({ top, behavior });
}

function scrollDeckToPage(page, { behavior = 'smooth' } = {}) {
  const container = state.deckContainer;
  if (!container) return;
  measureDeckPages();
  const pg = state.deckPages.find((p) => p.num === page);
  if (!pg) return;
  container.scrollTo({ top: Math.max(0, pg.top - 8), behavior });
}

/* ---------------- PDF ---------------- */

async function loadPdf(fileUrl, sourceUrl, sourceId = 'book') {
  const container = $('#pdf-scroll', view);
  if (!container) return;
  // Load token: a source switch while a big document is still fetching
  // starts a newer load; the older one must abandon its work instead of
  // mounting over the newer document, writing an error into its
  // container, or resetting its scroll.
  const myToken = ++pdfLoadToken;
  state.pdfContainer = container;
  state.pdfSourceId = sourceId;
  // Source switches reload into the same viewer: drop the previous document
  // and any in-flight chapter-click suppression (its target page belongs to
  // the old document). The race fix itself is unchanged — setActiveChapter
  // re-arms suppression for the next click.
  if (state.pdfDoc) { try { state.pdfDoc.destroy(); } catch { /* ignore */ } state.pdfDoc = null; }
  state.suppressSpyUntil = 0;
  state.suppressSpyPage = null;
  state.suppressSpyTop = null;
  let pdf;
  try {
    const url = sourceUrl && /\.pdf(\?|#|$)/i.test(sourceUrl) ? sourceUrl : fileUrl;
    const task = pdfjsLib.getDocument({ url });
    pdf = await task.promise;
  } catch (err) {
    if (myToken !== pdfLoadToken) return; // superseded — the newer load owns the container now
    container.innerHTML = `<p class="reading-note">Could not load this PDF: ${esc(err.message)}</p>`;
    // No readable document: clear the outline so the chapter panel falls
    // back to the note headings as navigation (same as a slide deck).
    state.outline = [];
    renderChapterPanel();
    return;
  }
  if (myToken !== pdfLoadToken) { try { pdf.destroy(); } catch { /* ignore */ } return; }
  state.pdfDoc = pdf;

  // Outline (chapters) — resolve each destination to a page number.
  try {
    const outline = await pdf.getOutline();
    state.outline = await flattenOutline(pdf, outline || []);
  } catch {
    state.outline = [];
  }
  renderChapterPanel();

  await mountPdfViewer(container, pdf, {
    measure: measurePdfPages, onScroll: onPdfScroll, zoomKey: 'pdf', sourceId,
    isCurrent: () => myToken === pdfLoadToken,
  });
  if (myToken !== pdfLoadToken) return; // superseded mid-mount — leave the newer load's scroll alone
  // Left the reader while this document was still loading (the Admin
  // button / back link): the project is gone and the container is
  // detached — drop the document instead of mounting into nothing
  // (the state.project.cover check below would throw on the null
  // project, surfacing as an uncaught page error).
  if (!state.project) {
    try { pdf.destroy(); } catch { /* ignore */ }
    if (state.pdfDoc === pdf) state.pdfDoc = null;
    return;
  }

  // A source switch reloads the container: the old document's scroll offset
  // must not carry over numerically into the new one (it would land on
  // whatever page sits at that offset — e.g. p. 2 of the book after leaving
  // a 3-page memo at p. 2). A fresh load always starts at the top.
  container.scrollTop = 0;

  // Lazy cover: first page rendered small, posted once per open.
  if (!state.project.cover && !state.coverGenerated) {
    state.coverGenerated = true;
    generateCover(pdf);
  }
  onPdfScroll();
}

/* Load a PDF into the PDF tab: the book, or an extra PDF material.
   Mirrors ensureDeckLoaded (one in-flight load, skip when already loaded).
   Switching PDFs reloads the container, so the scroll position of the
   previous PDF is not kept — the book and the decks keep theirs because
   they live in separate containers. */
let pdfLoadPromise = null; // {sourceId, promise} — one in-flight PDF load
let pdfLoadToken = 0; // increments per loadPdf call; a stale load abandons its work (see loadPdf)

async function ensurePdfSourceLoaded(sourceId) {
  const id = sourceId || PAGE_ANCHOR_SOURCE_BOOK;
  if (state.pdfDoc && state.pdfSourceId === id) return;
  if (pdfLoadPromise && pdfLoadPromise.sourceId === id) {
    await pdfLoadPromise.promise;
    return;
  }
  pdfLoadPromise = { sourceId: id, promise: loadPdfSource(id) };
  try {
    await pdfLoadPromise.promise;
  } finally {
    if (pdfLoadPromise?.sourceId === id) pdfLoadPromise = null;
  }
}

async function loadPdfSource(sourceId) {
  // A source switch reloads the container at the top, and loadPdf's
  // trailing onPdfScroll would save page 1 and clobber the stored
  // position — so the load + restore run under the restore guard, and
  // the source returns to the page it was left on.
  state.restoringPosition = true;
  try {
    if (sourceId === PAGE_ANCHOR_SOURCE_BOOK) {
      await loadPdf(
        `/api/projects/${encodeURIComponent(state.project.slug)}/file`,
        state.project.url || state.project.sourceUrl || '',
        PAGE_ANCHOR_SOURCE_BOOK,
      );
    } else {
      const mat = state.materials.find((m) => String(m.id) === String(sourceId));
      if (!mat || mat.hasFile === false) {
        setSaveStatus(`Can’t open “${mat?.label || sourceId}” — its file is not in this project.`, 'error');
        return;
      }
      await loadPdf(
        `/api/projects/${encodeURIComponent(state.project.slug)}/materials/${encodeURIComponent(sourceId)}/file`,
        '',
        sourceId,
      );
    }
    restorePdfSourcePosition(sourceId);
  } finally {
    state.restoringPosition = false;
  }
  // The chapter panel's source note and the AI context line follow the
  // newly loaded PDF (same as loadDeckPdf for decks).
  state.activeSourceId = sourceId === PAGE_ANCHOR_SOURCE_BOOK ? null : sourceId;
  syncPdfPicker();
  renderChapterPanel();
  updateAiContext();
}

/* Shared PDF viewer mounting: one placeholder per page, canvases render
   lazily near the viewport (IntersectionObserver), scroll events throttled
   through requestAnimationFrame. Used by the book (loadPdf) and by slide
   decks (loadDeckPdf) so both tabs keep their own scroll position. */
/* Shared PDF viewer mounting: one placeholder per page, canvases render
   lazily near the viewport (IntersectionObserver), scroll events throttled
   through requestAnimationFrame. Used by the book (loadPdf) and by slide
   decks (loadDeckPdf) so both tabs keep their own scroll position.
   The scale is WIDTH-FITTING: the container's usable width over page 1's
   width in points, times the zoom multiplier (1 = fit width). A pane
   resize or a zoom change re-mounts at the new scale (see refitPdfViewer)
   — pages re-render, never CSS-stretched. */
async function mountPdfViewer(container, pdf, { measure, onScroll, zoomKey = 'pdf', sourceId = 'book', isCurrent = () => true }) {
  const page = await pdf.getPage(1);
  // A newer load started while this one was fetching: do not clear the
  // container — the newer load owns it now (see the load tokens).
  if (!isCurrent()) return;
  const pageWpt = page.getViewport({ scale: 1 }).width;
  const scale = fitScale(Math.max(200, container.clientWidth - 32), pageWpt)
    * (state.zoom[zoomKey] ?? 1);
  const vp = page.getViewport({ scale });
  const pageW = Math.floor(vp.width);
  const pageH = Math.floor(vp.height);
  container.innerHTML = '';
  const frag = document.createDocumentFragment();
  const placeholders = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const holder = document.createElement('div');
    holder.className = 'pdf-page';
    holder.dataset.page = String(n);
    holder.style.width = `${pageW}px`;
    holder.style.height = `${pageH}px`;
    holder.innerHTML = `<span class="page-num">p. ${n}</span>`;
    frag.appendChild(holder);
    placeholders.push(holder);
  }
  container.appendChild(frag);
  measure();
  // The re-fit record: what refitPdfViewer needs to decide whether the
  // width/scale moved and to rebuild at the new size.
  container._pdfMount = {
    pdf, measure, onScroll, zoomKey, sourceId, pageWpt, pageW, pageH,
    width: container.clientWidth, scale,
  };
  renderAnnotOverlays(container);

  const renderPage = async (holder) => {
    if (holder.dataset.rendered) return;
    holder.dataset.rendered = '1';
    try {
      const pg = await pdf.getPage(Number(holder.dataset.page));
      const viewport = pg.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const num = $('.page-num', holder);
      holder.insertBefore(canvas, num);
      await pg.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      // The canvas exists in the DOM while pdf.js is still painting it, so
      // the Screenshot button needs a finished-render flag, not just the
      // canvas: an unfinished canvas reads back blank white.
      holder.dataset.renderDone = '1';
    } catch {
      delete holder.dataset.rendered;
      delete holder.dataset.renderDone;
    }
  };

  // A re-mount into the same container (deck switches) drops the old
  // observer so it stops holding the detached placeholders.
  if (container._pdfObserver) container._pdfObserver.disconnect();
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => { if (e.isIntersecting) renderPage(e.target); });
  }, { root: container, rootMargin: '600px 0px' });
  container._pdfObserver = io;
  placeholders.forEach((h) => io.observe(h));

  // The scroll listener is bound once per element: the book container is
  // recreated on every renderReadingPane, and the deck container is
  // replaced on every deck load (see loadDeckPdf). The zoom listeners
  // ride along: Ctrl/Cmd+wheel (the trackpad pinch arrives as wheel
  // events with ctrlKey set in Chrome — and in Safari, which additionally
  // fires gesture events) zooms the document, never the whole page.
  // The wheel listener is non-passive so preventDefault can stop the
  // browser's own pinch-zoom; touch-action (CSS) keeps touch scrolling
  // while the browser stays out of touch pinch-zoom.
  if (!container.dataset.scrollBound) {
    container.dataset.scrollBound = '1';
    let ticking = false;
    container.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => { ticking = false; onScroll({ fromEvent: true }); });
    }, { passive: true });
    container.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      setZoom(zoomKey, zoomFromWheel(state.zoom[zoomKey] ?? 1, e.deltaY), { immediate: false });
    }, { passive: false });
    let gestureStartZoom = 1;
    container.addEventListener('gesturestart', (e) => {
      e.preventDefault();
      gestureStartZoom = state.zoom[zoomKey] ?? 1;
    });
    container.addEventListener('gesturechange', (e) => {
      e.preventDefault();
      setZoom(zoomKey, zoomFromGesture(gestureStartZoom, e.scale || 1), { immediate: false });
    });
    container.addEventListener('gestureend', (e) => { e.preventDefault(); });
  }
  pdfResizeObserver.observe(container);
}

/* Load a slide deck into the Slides tab's own container (the book PDF is
   never unloaded). The deck keeps its own document, page offsets and scroll
   position; it never touches the chapter panel (the panel stays the book's
   outline) or the scroll-spy. */
let deckLoadPromise = null; // {materialId, promise} — one in-flight deck load
let deckLoadToken = 0; // increments per loadDeckPdf call; a stale load abandons its work (see loadDeckPdf)
let leftPreviewTimer = null; // debounce for the left Preview tab's live sync

async function ensureDeckLoaded(materialId) {
  if (!materialId) return;
  if (state.deckDoc && state.deckMaterialId === materialId) return;
  if (deckLoadPromise && deckLoadPromise.materialId === materialId) {
    await deckLoadPromise.promise;
    return;
  }
  deckLoadPromise = { materialId, promise: loadDeckPdf(materialId) };
  try {
    await deckLoadPromise.promise;
  } finally {
    if (deckLoadPromise?.materialId === materialId) deckLoadPromise = null;
  }
}

async function loadDeckPdf(materialId) {
  const container = $('#deck-scroll', view);
  if (!container || !materialId) return;
  const mat = state.materials.find((m) => String(m.id) === String(materialId));
  // listMaterials() strips the server-side `file` path and reports only
  // `hasFile` — the file URL is built from the material id below, so the
  // guard must read hasFile, never mat.file (always undefined here).
  if (!mat || mat.hasFile === false) return;
  // Load token (same as loadPdf): a deck switch while a deck is still
  // fetching starts a newer load; the older one abandons its work.
  const myToken = ++deckLoadToken;
  // Replace the container so a re-mount never stacks scroll listeners on
  // the same element (mountPdfViewer binds them once per element). The
  // clone carries the data-scroll-bound flag as an attribute — drop it so
  // the fresh element gets its own listener.
  const fresh = container.cloneNode(false);
  delete fresh.dataset.scrollBound;
  container.replaceWith(fresh);
  state.deckContainer = fresh;
  state.deckMaterialId = materialId;
  // The context line (and the chapter panel's source note) follow the
  // newly chosen deck at once — the label resolves from state.materials,
  // so this does not wait for the async PDF load below.
  state.activeSourceId = materialId;
  updateAiContext();
  // The deck was chosen while viewing this chapter: opening the Slides tab
  // later keeps it until the chapter changes. A manual picker choice made
  // while viewing a chapter therefore survives tab toggles, while a chapter
  // clicked on the PDF tab re-resolves the deck on the next Slides open
  // (applyLeftTab). Recorded here — synchronously, before the async fetch —
  // so it captures the chapter at decision time, not at load completion.
  state.deckChapter = state.activeChapter ?? null;
  if (state.deckDoc) { try { state.deckDoc.destroy(); } catch { /* ignore */ } state.deckDoc = null; }
  fresh.innerHTML = `<p class="reading-note">Loading ${esc(mat.label || 'deck')}…</p>`;
  let pdf;
  try {
    const url = `/api/projects/${encodeURIComponent(state.project.slug)}/materials/${encodeURIComponent(materialId)}/file`;
    pdf = await pdfjsLib.getDocument({ url }).promise;
  } catch (err) {
    if (myToken !== deckLoadToken) return; // superseded — the newer load owns the container now
    fresh.innerHTML = `<p class="reading-note">Could not load this deck: ${esc(err.message)}</p>`;
    return;
  }
  if (myToken !== deckLoadToken) { try { pdf.destroy(); } catch { /* ignore */ } return; }
  state.deckDoc = pdf;
  await mountPdfViewer(fresh, pdf, {
    measure: measureDeckPages, onScroll: onDeckScroll, zoomKey: 'deck', sourceId: materialId,
    isCurrent: () => myToken === deckLoadToken,
  });
  if (myToken !== deckLoadToken) return; // superseded mid-mount — leave the newer load's scroll alone
  // The container is rebuilt at the top on every deck switch: return to
  // the slide this deck was left on (nothing stored -> stay on slide 1).
  restoreDeckPosition(materialId);
  // The Slides tab may have opened before the load finished; the chapter
  // panel's source note and the AI context line follow the loaded deck.
  if (state.leftTab === 'slides') {
    state.activeSourceId = materialId;
    renderChapterPanel();
    updateAiContext();
  }
  syncDeckPicker();
  updateDeckPageIndicator();
}

function measureDeckPages() {
  const container = state.deckContainer;
  if (!container) return;
  // Same hidden-panel guard as measurePdfPages: all-zero tops would make
  // currentDeckPage() return the last slide for any scrollTop.
  if (!container.getClientRects().length) return;
  state.deckPages = $$('.pdf-page', container).map((el) => ({
    num: Number(el.dataset.page),
    top: el.offsetTop,
  }));
}

function currentDeckPage() {
  const container = state.deckContainer;
  if (!container || !state.deckPages.length) return 1;
  const y = container.scrollTop + 80;
  let current = 1;
  for (const pg of state.deckPages) {
    if (pg.top <= y) current = pg.num;
    else break;
  }
  return current;
}

function updateDeckPageIndicator() {
  const el = $('#deck-page-indicator', view);
  if (!el) return;
  el.textContent = state.deckDoc
    ? `Slide ${currentDeckPage()} / ${state.deckDoc.numPages}`
    : '';
}

/* Deck scroll: the slide indicator + the AI context line follow the slide
   (no chapter follow — the deck has no chapter mapping of its own). */
function onDeckScroll({ fromEvent = false } = {}) {
  if (fromEvent) markPositionEstablished(state.deckMaterialId);
  updateDeckPageIndicator();
  updateAiContext();
  saveReadingPosition();
}

async function flattenOutline(pdf, items, depth = 0, out = []) {
  for (const item of items) {
    let pageNum = null;
    try {
      if (item.dest) {
        const dest = typeof item.dest === 'string'
          ? await pdf.getDestination(item.dest) : item.dest;
        if (Array.isArray(dest) && dest[0]) {
          const idx = await pdf.getPageIndex(dest[0]);
          pageNum = idx + 1;
        }
      }
    } catch { /* leave pageNum null */ }
    out.push({ title: String(item.title || ''), page: pageNum, depth });
    if (Array.isArray(item.items) && item.items.length) {
      await flattenOutline(pdf, item.items, depth + 1, out);
    }
  }
  return out;
}

function measurePdfPages() {
  const container = state.pdfContainer;
  if (!container) return;
  // A hidden panel reports offsetTop 0 for every page: measuring while the
  // PDF tab is hidden (a layout switch on the Slides/Preview tab, a chip
  // jump from the preview) would corrupt state.pdfPages with all-zero tops,
  // and currentPdfPage() would then return the last page for any scrollTop.
  // Keep the last good measurements instead; applyLeftTab re-measures on
  // return to the tab.
  if (!container.getClientRects().length) return;
  state.pdfPages = $$('.pdf-page', container).map((el) => ({
    num: Number(el.dataset.page),
    top: el.offsetTop,
  }));
}

function currentPdfPage() {
  const container = state.pdfContainer;
  if (!container || !state.pdfPages.length) return 1;
  const y = container.scrollTop + 80;
  let current = 1;
  for (const pg of state.pdfPages) {
    if (pg.top <= y) current = pg.num;
    else break;
  }
  return current;
}

function chapterForPage(pageNum) {
  // Resolve to the CHAPTER containing the page — a depth-0 outline entry —
  // never a subsection (depth 1+): subsections have no notes.md section,
  // so settling on one would strand note-follow, page anchors and AI
  // context ("Momentum" at p.100 instead of "Fitting models"). Entries
  // with a chapterMap match (a ## heading in notes.md) are the chapters;
  // front matter (Preface, Acknowledgements) and appendices (Notation,
  // Bibliography, Index) are skipped. When the map is empty — e.g. an
  // uploaded PDF whose headings never matched — any depth-0 entry counts.
  // Before the first chapter (cover / front matter) the first chapter is
  // current, so the note/AI context is never empty on the opening pages.
  const map = state.chapterMap || {};
  const mapped = state.outline.filter((ch) => ch.depth === 0 && ch.page != null
    && Object.prototype.hasOwnProperty.call(map, normalizeHeading(ch.title)));
  const pool = mapped.length
    ? mapped
    : state.outline.filter((ch) => ch.depth === 0 && ch.page != null);
  let best = null;
  for (const ch of pool) {
    if (ch.page <= pageNum) best = ch;
    else break;
  }
  return best || pool[0] || null;
}

function onPdfScroll({ fromEvent = false } = {}) {
  // Record the page even when the outline is empty (an outline-less PDF
  // still has pages worth anchoring to) — the spy below needs the outline.
  noteReadingImpression();
  // Only a real scroll event establishes the position: the direct call
  // at the end of loadPdf runs on a fresh mount sitting at the top, and
  // saving that would clobber the stored page before it is restored.
  if (fromEvent) markPositionEstablished(state.pdfSourceId);
  saveReadingPosition();
  if (!state.pdfDoc || !state.outline.length) return;
  if (Date.now() < state.suppressSpyUntil) {
    // A programmatic chapter-click scroll is still in flight: ignore the spy
    // so the clicked chapter stays active. Release early once the scroll has
    // arrived at (and stopped on) the target page — and resolve the chapter
    // for that page at once, so a programmatic jump (chapter click, anchor
    // chip) updates the active chapter immediately instead of waiting for
    // the next manual scroll, which would leave AI context and anchors
    // pointing at the stale chapter. The timestamp is the backstop for a
    // scroll that can never reach its target (e.g. clamped at max
    // scrollTop on the last page).
    const arrived = state.suppressSpyPage != null
      && state.pdfContainer
      && state.suppressSpyTop != null
      && currentPdfPage() >= state.suppressSpyPage
      && Math.abs(state.pdfContainer.scrollTop - state.suppressSpyTop) <= 2;
    if (!arrived) return;
    state.suppressSpyUntil = 0;
    state.suppressSpyPage = null;
    state.suppressSpyTop = null;
    // Fall through to the spy below.
  }
  const ch = chapterForPage(currentPdfPage());
  if (ch && normalizeHeading(ch.title) !== state.activeChapter) {
    setActiveChapter(ch, { scrollNotebook: true });
  }
}

async function generateCover(pdf) {
  try {
    const page = await pdf.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const scale = 300 / vp.width;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    const dataUrl = canvas.toDataURL('image/png');
    await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/cover`, 'POST', { dataUrl });
    state.project.cover = 'cover.png';
  } catch {
    // Lazy cover generation is best-effort; ignore failures silently.
  }
}

/* ---------------- chapter panel ---------------- */

function resolvedChapterHeading(chapter) {
  // User override (chapterMap) wins; otherwise the shared matching rule.
  // Canonical backend shape: { "<normalized outline title>": <heading index> },
  // e.g. {"introduction": 0, "supervised learning": 1, ...}. Lookup order:
  // chapterMap[normalizeHeading(title)] (if in range) -> auto-match -> null.
  // The index counts ## headings only (h2Headings): ### sub-headings must
  // not shift it — see h2Headings.
  // Chapters resolve against notes.md's headings (the master), never the
  // open note's — notes.md opens in the editor only via Manage → Edit.
  const h2 = h2Headings(notesMdHeadings());
  const override = state.chapterMap[normalizeHeading(chapter.title)];
  if (typeof override === 'number' && h2[override]) {
    return h2[override];
  }
  return matchHeading(chapter.title, h2);
}

function renderChapterPanel() {
  const panel = $('#chapter-panel', view);
  if (!panel) return;
  const kind = String(state.project?.kind || '').toLowerCase();

  // A slide deck has no PDF outline of its own: when the active source's PDF
  // yields no outline, state.outline is empty and this falls through to the
  // note-headings nav below — nothing is invented.
  const sourceNote = state.activeSourceId
    ? `<p class="chapter-source">Source: ${esc(activeSourceLabel())}</p>` : '';

  // Videos are chapters too: one row per video material, in project
  // order, with its stored playback position as a suffix. Shared by
  // both branches below (PDF outline mode and headings mode).
  const videoRowsHtml = () => {
    const videos = videoMaterialsList();
    if (!videos.length) return '';
    return `<h2>Videos</h2>` + videos.map((m) => {
      const secs = videoStoredSeconds(m.id);
      const isActive = state.videoMaterialId === m.id;
      return `<button type="button" class="chapter-row chapter-video-row${isActive ? ' active' : ''}"
          data-video="${esc(m.id)}">${esc(m.label || m.id)}${secs > 0 ? `<span class="chapter-page">${formatVideoSeconds(secs)}</span>` : ''}</button>`;
    }).join('');
  };
  const bindVideoRows = () => {
    $$('.chapter-video-row', panel).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mat = videoMaterialsList().find((mm) => String(mm.id) === String(btn.dataset.video));
        if (!mat) return;
        state.videoMaterialId = mat.id;
        state.activeChapter = null; // drop the PDF/heading highlight
        setLeftTab('video');
        await ensureVideoLoaded(mat.id);
        renderChapterPanel();
      });
    });
  };

  if (kind === 'pdf' && state.outline.length) {
    // The manual chapterMap override ("Link to a note heading…") lives
    // behind the Edit links toggle: off by default the panel is clean
    // chapter rows; on, every row gets its dropdown, with the currently
    // resolved heading (override or auto-match) pre-selected so the mode
    // is a real link editor — including for chapters whose auto-match is
    // wrong, which the old always-on dropdowns could never fix (they only
    // showed for unmatched chapters).
    const editLinks = state.editChapterLinks;
    panel.innerHTML = `<div class="chapter-head"><h2>Chapters</h2>
      <button type="button" id="edit-links-toggle" class="chapter-edit-toggle${editLinks ? ' active' : ''}"
        aria-pressed="${editLinks}" title="Show the chapter → note heading link dropdowns">✎ Edit links</button>${popoutButtonHtml('nav')}</div>${sourceNote}` + state.outline.map((ch, i) => {
      const matched = resolvedChapterHeading(ch);
      const isActive = state.activeChapter === normalizeHeading(ch.title);
      const indent = ch.depth ? ` style="padding-left:${16 + ch.depth * 14}px"` : '';
      let row = `<button type="button" class="chapter-row${isActive ? ' active' : ''}"
          data-chapter="${i}"${indent}>${esc(ch.title)}${ch.page != null ? `<span class="chapter-page">p. ${ch.page}</span>` : ''}</button>`;
      if (editLinks) {
        const h2 = h2Headings(notesMdHeadings());
        const matchedIdx = matched ? h2.findIndex((h) => h.norm === matched.norm) : -1;
        row += `<div class="chapter-link">
          <select data-link-chapter="${i}" aria-label="Link chapter to a note heading">
            <option value="">Link to a note heading…</option>
            ${h2.map((h, hi) => `<option value="${hi}"${hi === matchedIdx ? ' selected' : ''}>${esc(h.text)}</option>`).join('')}
          </select>
        </div>`;
      }
      return row;
    }).join('') + videoRowsHtml();

    $('#edit-links-toggle', panel)?.addEventListener('click', () => {
      state.editChapterLinks = !state.editChapterLinks;
      renderChapterPanel();
    });

    $$('.chapter-row[data-chapter]', panel).forEach((btn) => {
      btn.addEventListener('click', () => {
        const ch = state.outline[Number(btn.dataset.chapter)];
        setActiveChapter(ch, { scrollNotebook: true, scrollPdf: true });
      });
    });
    $$('select[data-link-chapter]', panel).forEach((sel) => {
      sel.addEventListener('change', async () => {
        const ch = state.outline[Number(sel.dataset.linkChapter)];
        if (sel.value === '' || !ch) return;
        state.chapterMap[normalizeHeading(ch.title)] = Number(sel.value);
        try {
          await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/chapter-map`,
            'POST', { mapping: state.chapterMap });
        } catch {
          // Keep the local mapping even if the save failed; it still works this visit.
        }
        renderChapterPanel();
      });
    });
    bindVideoRows();
    syncFloatChrome('nav');
    return;
  }

  // No PDF outline (or not a PDF): the master note's ## headings are the nav.
  const headings = notesMdHeadings();
  panel.innerHTML = `<div class="chapter-head"><h2>${kind === 'pdf' ? 'Headings' : 'Notes'}</h2>${popoutButtonHtml('nav')}</div>${sourceNote}` +
    (headings.length
      ? headings.map((h, i) => `
          <button type="button" class="chapter-row${state.activeChapter === h.norm ? ' active' : ''}"
            data-heading="${i}">${esc(h.text)}</button>`).join('')
      : `<p class="chapter-empty">No headings yet — add a <code>## Heading</code>
         to your note and it will show up here as navigation.</p>`) + videoRowsHtml();
  $$('.chapter-row[data-heading]', panel).forEach((btn) => {
    btn.addEventListener('click', () => {
      const h = headings[Number(btn.dataset.heading)];
      state.activeChapter = h.norm;
      $$('.chapter-row', panel).forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      scrollNotebookToHeading(h);
    });
  });
  bindVideoRows();
  syncFloatChrome('nav');
}

function setActiveChapter(chapter, { scrollNotebook = false, scrollPdf = false } = {}) {
  state.activeChapter = normalizeHeading(chapter.title);
  $$('#chapter-panel .chapter-row').forEach((row) => {
    const idx = Number(row.dataset.chapter);
    row.classList.toggle('active', !Number.isNaN(idx) && state.outline[idx] === chapter);
  });
  if (scrollPdf && chapter.page != null && state.pdfContainer) {
    const pg = state.pdfPages.find((p) => p.num === chapter.page);
    if (pg) {
      const top = Math.max(0, pg.top - 8);
      // Arm scroll-spy suppression for this programmatic scroll (see state):
      // the smooth scroll fires scroll events the whole way, and the spy
      // would otherwise overwrite the clicked chapter with an intermediate
      // chapter as the scroll passes through it. The 3000ms backstop covers
      // a scroll that never lands on its target; onPdfScroll releases early
      // on arrival and resolves the chapter for the target page.
      state.suppressSpyUntil = Date.now() + 3000;
      state.suppressSpyPage = chapter.page;
      state.suppressSpyTop = top;
      state.pdfContainer.scrollTo({ top, behavior: 'smooth' });
    }
  }
  if (scrollNotebook) {
    const heading = resolvedChapterHeading(chapter);
    scrollNotebookToHeading(heading); // null -> leave the notebook alone
  }
  updateAiContext(); // keep the Ask AI panel's context line live
  followDeckToChapter(chapter);
  scrollLeftPreviewToChapter();
}

/* The Slides tab follows the chapter: when the chapter has its own deck,
   the tab switches to it (picker + viewer). When it has none, the current
   deck stays. Only acts while the Slides tab is open — otherwise the deck
   is picked up when the tab opens (defaultDeckId). */
function followDeckToChapter(chapter) {
  if (state.leftTab !== 'slides') return;
  const deck = deckForChapter(chapter.title);
  if (!deck || deck.hasFile === false) return;
  if (deck.id === state.deckMaterialId) return;
  syncDeckPicker();
  ensureDeckLoaded(deck.id);
}

/* The Labs section never follows the chapter: the index lists the labs and
   the user chooses which one to open by clicking it. No chapter click,
   scroll-spy move, or tab change ever opens, switches, or expands a lab. */

/* Keep the cached notes.md text fresh (the left Preview tab renders from
   it when the active right tab is not notes.md). */
function syncNotesMdCache(text) {
  state.notesMdContent = typeof text === 'string' ? text : null;
}

/* Render the left Preview tab from notes.md: the active note's content
   when notes.md is open, else the cached text, fetched lazily. The preview
   keeps its scroll position across re-renders; with follow=true it scrolls
   to the current chapter once (tab open), never on content updates. */
/* The Preview tab's note picker (like the Slides tab's deck picker): the
   project's markdown notes, master notes.md included. The effective note
   is the manual pick, else the active markdown note, else the master. */
function mdNotes() {
  const notes = (state.notes || []).filter((n) => n.kind === 'md');
  notes.sort((a, b) => (a.name === 'notes.md' ? -1 : b.name === 'notes.md' ? 1 : a.name.localeCompare(b.name)));
  return notes;
}

/* The markdown notes Note AI Apply may write to: every .md note EXCEPT
   the master notes.md — notes.md is the read-only directory (preview
   only, never an editor tab), not a place AI writes into. */
function editableMdNotes() {
  return mdNotes().filter((n) => n.name !== 'notes.md');
}

/* Default Apply destination: the editable note open in the right pane,
   else the first editable note. Null when the project has no editable
   note — Apply is disabled then, never filed into notes.md. */
function defaultAiApplyDest() {
  const dests = editableMdNotes();
  if (state.activeTabKind === 'note' && state.activeNoteKind === 'md' && state.activeNoteName) {
    const open = dests.find((n) => n.name === state.activeNoteName);
    if (open) return open;
  }
  return dests[0] || null;
}

function previewNoteName() {
  const names = mdNotes().map((n) => n.name);
  if (state.previewNoteName && names.includes(state.previewNoteName)) {
    return state.previewNoteName;
  }
  if (state.activeNoteKind === 'md' && state.activeNoteName && names.includes(state.activeNoteName)) {
    return state.activeNoteName;
  }
  if (names.includes('notes.md')) return 'notes.md';
  return names[0] || null;
}

function syncPreviewNotePicker() {
  const sel = $('#preview-note-picker', view);
  if (!sel) return;
  const current = previewNoteName();
  sel.innerHTML = mdNotes().map((n) => (
    `<option value="${esc(n.name)}"${n.name === current ? ' selected' : ''}>${esc(n.name)}</option>`
  )).join('');
}

/* Fetch the previewed note's text: the live editor content when it is
   the active note, the notes.md cache when that is it, else the API. */
async function previewNoteText() {
  const name = previewNoteName();
  if (!name) return { name, text: '' };
  if (state.activeTabKind === 'note' && state.activeNoteName === name) {
    return { name, text: state.activeNoteContent };
  }
  if (name === 'notes.md' && state.notesMdContent != null) {
    return { name, text: state.notesMdContent };
  }
  try {
    const data = await apiGet(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(name)}`);
    const text = typeof data === 'string' ? data : (data.content ?? '');
    if (name === 'notes.md') state.notesMdContent = text;
    return { name, text };
  } catch {
    return { name, text: '' };
  }
}

/* Download the note currently being previewed (the old toolbar Export
   notes, moved here next to the picker). Local assets/... images the note
   references are embedded as base64 data URIs, so the downloaded .md
   shows the images when opened elsewhere; external URLs stay as-is. */
async function exportPreviewedNote() {
  const { name, text } = await previewNoteText();
  if (!name) return;
  const embedded = await embedAssetsInMarkdown(text, async (file) => {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(state.project.slug)}/assets/${encodeURIComponent(file)}`);
      if (!res.ok) return null;
      const blob = await res.blob();
      return await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error('read failed'));
        r.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  });
  downloadBlob(embedded, `${state.project.slug}-${name}`);
}

async function renderLeftPreview({ follow = false } = {}) {
  const el = $('#left-md-preview', view);
  if (!el) return;
  const { text } = await previewNoteText();
  renderMdPreview(el, text);
  if (follow) scrollLeftPreviewToChapter(false);
}

/* Scroll the left Preview tab to the current chapter's heading. */
function scrollLeftPreviewToChapter(smooth = true) {
  const scroll = $('#left-preview-scroll', view);
  const el = $('#left-md-preview', view);
  if (!scroll || !el) return;
  const ch = activeOutlineChapter();
  if (!ch) return;
  const heading = resolvedChapterHeading(ch);
  if (!heading) return;
  const target = el.querySelector(`[data-h="${CSS.escape(heading.norm)}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
}

/* Scroll the notebook pane to a heading. Guards: never while the markdown
   editor textarea is focused (user typing). The Follow toggle is gone
   (toolbar removed 2026-11-11) — the scroll-spy follow itself stays
   always on, as it was by default.
   A heading with no match never scrolls the notebook: top-of-note is never a
   useful destination, so a null heading (or a heading with no element in the
   rendered note) leaves the notebook exactly where it is. */
function scrollNotebookToHeading(heading) {
  if (state.editorFocused) return;
  if (!heading) return;
  const body = $('.notebook-body', view);
  if (!body) return;

  if (state.activeNoteKind === 'ipynb') {
    const el = body.querySelector(`[data-h="${CSS.escape(heading.norm)}"]`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  // Edit mode: scroll the textarea so the heading line is visible — but
  // only when the open note actually has that heading (chapters resolve
  // against notes.md, which opens in the editor only via Manage → Edit).
  const ta = $('.md-editor', body);
  if (!ta) return;
  const match = (state.headings || []).find((hh) => hh.norm === heading.norm);
  if (!match) return;
  const lines = ta.value.split('\n');
  const idx = Math.min(match.line ?? 0, lines.length - 1);
  const lineHeight = 22; // 13.5px font * 1.65 line-height
  ta.scrollTop = Math.max(0, idx * lineHeight - 40);
}

/* ---------------- notebook ---------------- */

/* The note the right pane opens by default: the first editable markdown
   note, else the first other note — never notes.md (read-only, preview
   only). Null when the project has no editable note. */
/* Fallback when the active note is closed or deleted: the first OPEN
   tab (a markdown note first) — a closed file is never re-opened
   behind his back. Null when no tab is open: the pane shows the Files
   directory instead. */
function defaultEditorNote() {
  const open = (state.notes || []).filter((n) => state.openNotes?.has(n.name));
  return open.find((n) => n.kind === 'md' && n.name !== 'notes.md')
    || open.find((n) => n.name !== 'notes.md')
    || null;
}

/* Open-tabs persistence (see openTabs.js): one localStorage entry per
   project, holding the owned notes plus the lab / section notebook tabs
   and which tab was active — so a refresh brings back the working set
   exactly as he left it. A failed write never blocks the UI. */
function readStoredOpenTabs() {
  try { return window.localStorage.getItem(openTabsKey(state.project.slug)); } catch { return null; }
}

/* The active working tab, in the store's shape — null when no tab is
   active (notes.md never has a tab, so it is never the active tab). */
function activeWorkTab() {
  if (state.activeTabKind === 'lab' && state.activeLab) {
    return { kind: 'lab', chapter: state.activeLab.chapter, name: state.activeLab.name };
  }
  if (state.activeTabKind === 'section' && state.activeSection) {
    return { kind: 'section', sectionId: state.activeSection.sectionId, name: state.activeSection.name };
  }
  if (state.activeTabKind === 'note' && state.activeNoteName && state.activeNoteName !== 'notes.md') {
    return { kind: 'note', name: state.activeNoteName };
  }
  return null;
}

function persistWorkTabs() {
  try {
    window.localStorage.setItem(openTabsKey(state.project.slug), serializeWorkTabs({
      notes: state.openNotes,
      labs: state.labTabs,
      sections: state.sectionTabs,
      active: activeWorkTab(),
    }));
  } catch { /* ignore */ }
}

/* No editable note is open: clear the editor state so the right pane
   shows its empty state (notes.md opens here only via Manage → Edit). */
function clearActiveNote() {
  state.activeTabKind = 'note';
  state.activeLab = null;
  state.activeSection = null;
  state.activeNoteName = null;
  state.activeNoteKind = 'md';
  state.activeNoteContent = '';
  state.activeNotebook = null;
  state.headings = [];
}

async function loadNote(name) {
  // Leaving the current notebook: record the cell he is on before the
  // new one replaces it (the DOM still shows the old notebook here).
  saveNotebookPositionNow();
  cancelNbPositionSave();
  // notes.md is read-only: it never opens in the right pane — EXCEPT when
  // the Management page's Edit action asked for it (state.notesMdEditing).
  // Then it loads as a normal editable tab. Otherwise show it in the left
  // preview instead and leave the editor alone.
  if (name === 'notes.md' && !state.notesMdEditing) {
    state.previewNoteName = 'notes.md';
    renderLeftPreview();
    return;
  }
  const slug = state.project.slug;
  // Activation token: tab switches, opens and close-fallbacks all race
  // through this loader (each awaits a GET). The LAST requested
  // activation wins — an older one resolving late must not clobber the
  // newer active tab (a close's fallback load resolving after the user
  // already clicked another tab used to yank them back).
  const token = ++activationSeq;
  const data = await apiGet(`/api/projects/${encodeURIComponent(slug)}/notes/${encodeURIComponent(name)}`);
  if (token !== activationSeq) return; // superseded by a newer activation
  const content = typeof data === 'string' ? data : (data.content ?? '');
  state.activeTabKind = 'note';
  state.activeLab = null;
  state.activeSection = null;
  state.activeNoteName = name;
  state.activeNoteKind = name.toLowerCase().endsWith('.ipynb') ? 'ipynb' : 'md';
  state.activeNoteContent = content;
  state.activeNotebook = null;
  if (name === 'notes.md') syncNotesMdCache(content);
  if (state.activeNoteKind === 'ipynb') {
    try { state.activeNotebook = JSON.parse(content || '{"cells":[]}'); }
    catch { state.activeNotebook = { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }; }
    if (!Array.isArray(state.activeNotebook.cells)) state.activeNotebook.cells = [];
    state.headings = headingsFromNotebook(state.activeNotebook);
    resetExecCounter();
    // A genuine open: renderIpynbBody returns to the cell he was on.
    pendingNbPositionKey = notebookKey();
  } else {
    state.headings = headingsFromMarkdown(content);
  }
  // The active tab changed: persist it so a refresh re-opens this tab.
  persistWorkTabs();
}

/* Continue execution_count from the highest count already stored in the
   notebook (0 when none ran yet), so a reloaded notebook keeps counting. */
function resetExecCounter() {
  state.execCounter = 0;
  (state.activeNotebook?.cells ?? []).forEach((c) => {
    if (typeof c.execution_count === 'number') {
      state.execCounter = Math.max(state.execCounter, c.execution_count);
    }
  });
}

/* Note rename/delete (AV TabContainer style). Tabs always display as
   plain labels; rename is entered explicitly with a double-click on
   the tab name. In rename mode the input looks exactly like the tab
   label — transparent, borderless, same font — and its width follows
   the name (AV AutosizeInput equivalent), so a long name is never cut
   off. Enter/blur commits, Escape cancels. Delete is two-click: the
   first click arms the tab's × for 2s, the second confirms. notes.md —
   the master filing home — has no tab at all (except while the Management
   page's Edit action has it open), and the server refuses to rename or
   delete it. */
let armedNoteDelete = null;
let armedNoteDeleteTimer = 0;
// Set by the Management page's Edit action: openProject then opens notes.md
// as an editable tab for this slug (one-shot, consumed on open).
let pendingNotesMdEditSlug = null;
// Set by a Management page Open link: openProject then opens the reader on
// that source for this slug (one-shot, consumed on open). sourceId is
// 'book' (the main PDF) or a material id (an extra PDF or a slide deck).
let pendingOpenSource = null;
// Set by a Management page section row: openProject then opens that static
// notebook for this slug (one-shot, consumed on open). A Labs entry opens
// through the labs API; any other section entry through the section API.
let pendingSectionNotebook = null;
/* Activation sequence for loadNote/loadLab (see loadNote): the latest
   requested activation wins over any earlier one still in flight. */
let activationSeq = 0;
let noteRenameSuppressed = false;
let renamingNoteName = null;
let paneRendering = false;
// True while renderNotebookPane is rebuilding the tab bar: a rename
// input focused at that moment is destroyed by the rebuild, and its
// blur fires synchronously inside the innerHTML assignment — that
// blur is a render artifact, not a user commit (see commitNoteRename).

function sizeNoteTabInput(input) {
  // Size the rename input to its text with a hidden mirror span in the
  // same font (AV's AutosizeInput does the same) — no fixed width, so
  // the name is never squeezed or cut off.
  let mirror = document.getElementById('note-tab-input-mirror');
  if (!mirror) {
    mirror = document.createElement('span');
    mirror.id = 'note-tab-input-mirror';
    mirror.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;top:-9999px;left:-9999px;';
    document.body.appendChild(mirror);
  }
  const cs = getComputedStyle(input);
  mirror.style.font = cs.font;
  mirror.textContent = input.value || 'x';
  input.style.width = `${mirror.offsetWidth + 2}px`;
}

function enterNoteRename(name) {
  if (name === 'notes.md') return; // the Master is never renamed
  renamingNoteName = name;
  renderNotebookPane(); // focus + selection happen at the end of the render
}

function suppressNoteRenameCommit() {
  // Clicking the tab's own × blurs the rename input; the delete intent
  // wins and the half-typed rename is dropped. The blur runs
  // synchronously inside this mousedown, so clear the flag next tick.
  noteRenameSuppressed = true;
  setTimeout(() => { noteRenameSuppressed = false; }, 0);
}

/* Manual double-click detection. The dblclick DOM event cannot be
   trusted here: a single click on a tab or a Files row switches/opens
   the file and re-renders the bar/panel, so with a human double-click
   interval the second click lands on a NEW element and Chrome never
   fires dblclick at all (the first click's target was destroyed by
   the re-render). The tracker lives in module state, so it survives
   the re-render. One tracker per surface, so a click in one place can
   never arm a rename in the other. */
function makeDoubleClickTracker(windowMs = 500) {
  let last = { name: null, at: 0 };
  return (name) => {
    const now = Date.now();
    const dbl = last.name === name && now - last.at < windowMs;
    last = { name, at: now };
    return dbl;
  };
}
const isTabDoubleClick = makeDoubleClickTracker();
const isFilesDoubleClick = makeDoubleClickTracker();

function cancelNoteRename(input) {
  renamingNoteName = null;
  input.dataset.done = '1';
  input.blur();
  renderNotebookPane();
}

async function commitNoteRename(oldName, input) {
  // Blur fired while the tab bar is being re-rendered (the input is
  // destroyed by the rebuild, e.g. the pending tab switch behind a
  // double-click on an inactive tab): not a user commit — leave rename
  // mode alone so the re-render restores the input. A disconnected
  // input is the same case (blur from removal, not from the user).
  if (paneRendering || !input.isConnected) return;
  renamingNoteName = null;
  if (input.dataset.done) return;
  input.dataset.done = '1';
  if (noteRenameSuppressed) return; // the delete click owns the next render
  const name = input.value.trim();
  if (!name || name === oldName) { renderNotebookPane(); return; }
  // A rename keeps the file's kind: a notebook stays a notebook, a
  // markdown note stays a markdown note — the extension cannot change.
  const ext = oldName.toLowerCase().endsWith('.ipynb') ? '.ipynb' : '.md';
  if (!name.toLowerCase().endsWith(ext)) {
    renderNotebookPane();
    setSaveStatus(`Rename failed: the name must end with ${ext}.`, 'error');
    return;
  }
  if (state.notes.some((n) => n.name === name)) {
    renderNotebookPane();
    setSaveStatus(`Rename failed: ${name} already exists.`, 'error');
    return;
  }
  if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
  try {
    const data = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(oldName)}/rename`, 'POST', { name });
    applyNoteRename(oldName, name, data?.notesMd);
  } catch (err) {
    renderNotebookPane();
    setSaveStatus(`Rename failed: ${err.message}`, 'error');
    return;
  }
  // Status last: renderNotebookPane rebuilds the tab bar (and with it
  // #save-status), so a message set before the render would be wiped.
  renderNotebookPane();
  renderChapterPanel();
  renderLeftPreview();
  setSaveStatus(`Renamed to ${name}.`);
}

/* Shared post-rename bookkeeping for a top-level note/notebook file:
   the notes list, the open tabs, the active + preview names, and the
   notes.md link cache (the server retargets the renamed file's link
   entries; the returned text syncs the cache). Callers do their own
   re-render + status. */
function applyNoteRename(oldName, name, notesMd) {
  // The server retargets the note's link entries in notes.md; sync the
  // cache from the returned text.
  if (typeof notesMd === 'string') syncNotesMdCache(notesMd);
  const entry = state.notes.find((n) => n.name === oldName);
  if (entry) entry.name = name;
  if (state.openNotes.has(oldName)) {
    state.openNotes.delete(oldName);
    state.openNotes.add(name);
    persistWorkTabs();
  }
  if (state.activeNoteName === oldName) state.activeNoteName = name;
  if (state.previewNoteName === oldName) state.previewNoteName = name;
}

function armNoteDelete(name) {
  if (armedNoteDelete !== name) {
    if (armedNoteDeleteTimer) window.clearTimeout(armedNoteDeleteTimer);
    armedNoteDelete = name;
    armedNoteDeleteTimer = window.setTimeout(() => {
      armedNoteDelete = null;
      renderNotebookPane();
    }, 2000);
    renderNotebookPane();
    return;
  }
  if (armedNoteDeleteTimer) window.clearTimeout(armedNoteDeleteTimer);
  armedNoteDelete = null;
  deleteNote(name);
}

async function deleteNote(name) {
  if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
  try {
    const data = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(name)}`, 'DELETE');
    // The server cascades the delete into notes.md (link entries for the
    // file leave with it); sync the cache from the returned text.
    if (data && typeof data.notesMd === 'string') syncNotesMdCache(data.notesMd);
  } catch (err) {
    renderNotebookPane();
    setSaveStatus(`Delete failed: ${err.message}`, 'error');
    return;
  }
  state.notes = state.notes.filter((n) => n.name !== name);
  state.openNotes.delete(name);
  persistWorkTabs();
  if (state.previewNoteName === name) state.previewNoteName = null;
  if (state.activeTabKind === 'note' && state.activeNoteName === name) {
    await activateFallbackTab();
  }
  // Status last: renderNotebookPane rebuilds the tab bar (and with it
  // #save-status), so a message set before the render would be wiped.
  renderNotebookPane();
  renderChapterPanel();
  renderLeftPreview();
  setSaveStatus(`Deleted ${name}.`);
}

function renderNotebookPane() {
  const pane = $('#notebook-pane', view);
  if (!pane) return;
  // A rename in progress for a note that no longer exists (deleted
  // elsewhere) leaves rename mode instead of rendering a stale input.
  if (renamingNoteName && !state.notes.some((n) => n.name === renamingNoteName)) renamingNoteName = null;
  // The tab bar is rebuilt below (innerHTML), which resets its
  // horizontal scroll to 0 — preserve it, or a double-click on a tab
  // in a scrolled bar lands its second click on a different tab.
  const tabsScrollLeft = pane.querySelector('#notebook-tabs')?.scrollLeft ?? 0;
  // No toolbar row: the tab bar is on top, the editor/notebook directly
  // below. Preview lives in the left pane (picker + Export next to it),
  // Ask AI in the top bar, + Note here / new note / new notebook / labs
  // in the + menu, and everything autosaves (see renderNotebookBody and
  // saveNotebook) — so nothing needs a Save button.
  paneRendering = true;
  // The tab bar is on top, the editor/notebook directly below. The Files
  // directory lives in its own rightmost panel now (top-bar Files
  // toggle), never inside this pane.
  pane.innerHTML = `
    <div class="notebook-tabs" id="notebook-tabs"></div>
    <div class="notebook-body" id="notebook-body"></div>`;
  paneRendering = false;

  const tabs = $('#notebook-tabs', pane);
  state.notes.forEach((n) => {
    // notes.md is read-only: it has no editor tab (browse + preview it
    // from the left pane's Markdown preview picker) — UNLESS the
    // Management page's Edit action opened it (state.notesMdEditing).
    // A note whose tab was closed stays out of the bar until it is
    // re-opened from Files.
    if (n.name === 'notes.md' && !state.notesMdEditing) return;
    if (n.name !== 'notes.md' && !state.openNotes.has(n.name)) return;
    const isActive = state.activeTabKind === 'note' && n.name === state.activeNoteName;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `note-tab${isActive ? ' active' : ''}`;
    if (renamingNoteName === n.name) {
      // Rename mode (entered by double-click): a borderless input
      // styled exactly like the tab label; Enter/blur commits, Escape
      // cancels. It grows with the name as you type.
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'note-tab-input';
      input.value = n.name;
      input.title = 'Rename this note (Enter to confirm, Esc to cancel)';
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('input', () => sizeNoteTabInput(input));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
        if (e.key === 'Escape') { e.preventDefault(); cancelNoteRename(input); }
      });
      input.addEventListener('blur', () => commitNoteRename(n.name, input));
      tab.appendChild(input);
    } else {
      tab.textContent = n.name;
      if (n.name !== 'notes.md') tab.title = 'Double-click to rename';
    }
    // × only closes (hides) the tab — the file stays on disk and
    // re-opens from Files. Deleting a file lives in the Files directory
    // now (two-click arm there); a tab × never deletes anything.
    // Seeded labs were already close-only; owned notes/notebooks match
    // them now.
    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '✕';
    close.title = 'Close tab';
    close.addEventListener('mousedown', () => suppressNoteRenameCommit());
    close.addEventListener('click', (e) => { e.stopPropagation(); closeNoteTab(n.name); });
    tab.appendChild(close);
    tab.addEventListener('click', async () => {
      // Double-click to rename, detected here (not via the dblclick
      // event — see makeDoubleClickTracker): the second click of a
      // double-click is what enters rename mode.
      if (isTabDoubleClick(n.name)) { enterNoteRename(n.name); return; }
      if (isActive) return;
      await loadNote(n.name);
      renderNotebookPane();
      renderChapterPanel();
    });
    tabs.appendChild(tab);
  });
  // (No dblclick listener on the tab bar: the rename entry is the
  // manual double-click detection in the tab click handler above —
  // the dblclick event never fires once the first click's tab switch
  // has re-rendered the bar.)
  // Labs opened as tabs (v1.1): only the opened lab becomes a tab.
  state.labTabs.forEach((lab) => {
    const isActive = state.activeTabKind === 'lab' && state.activeLab
      && state.activeLab.chapter === lab.chapter && state.activeLab.name === lab.name;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `note-tab lab-tab${isActive ? ' active' : ''}`;
    tab.title = `${lab.chapter}/${lab.name}`;
    const label = document.createElement('span');
    label.textContent = labDisplayName(lab.name);
    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '✕';
    close.title = 'Close lab tab';
    close.addEventListener('click', (e) => { e.stopPropagation(); closeLabTab(lab); });
    tab.append(label, close);
    tab.addEventListener('click', async () => {
      if (isActive) return;
      await loadLab(lab.chapter, lab.name);
      renderNotebookPane();
      renderChapterPanel();
    });
    tabs.appendChild(tab);
  });
  // Section notebooks opened as tabs: only the opened notebook becomes
  // a tab, like a lab tab.
  state.sectionTabs.forEach((sectionTab) => {
    const isActive = state.activeTabKind === 'section' && state.activeSection
      && state.activeSection.sectionId === sectionTab.sectionId && state.activeSection.name === sectionTab.name;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `note-tab section-tab${isActive ? ' active' : ''}`;
    tab.title = `${sectionTab.sectionId}/${sectionTab.name}`;
    const label = document.createElement('span');
    label.textContent = labDisplayName(sectionTab.name);
    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '✕';
    close.title = 'Close notebook tab';
    close.addEventListener('click', (e) => { e.stopPropagation(); closeSectionTab(sectionTab); });
    tab.append(label, close);
    tab.addEventListener('click', async () => {
      if (isActive) return;
      await loadSectionNotebook(sectionTab.sectionId, sectionTab.name);
      renderNotebookPane();
      renderChapterPanel();
    });
    tabs.appendChild(tab);
  });
  // The + ADD menu lives in the Files panel header now (the rightmost
  // panel, like Chapters on the left) — not in the tab bar.
  // Autosave status lives at the right end of the tab bar.
  const status = document.createElement('span');
  status.className = 'save-status';
  status.id = 'save-status';
  tabs.appendChild(status);
  // Pop-out button at the far right of the tab bar.
  tabs.appendChild(makePopoutButton('notebook'));

  // A rename in progress survives a re-render (e.g. the pending tab
  // switch behind a double-click on an inactive tab recreates the
  // input) — put the focus back in it, text selected.
  if (renamingNoteName) {
    const input = $('.note-tab-input', tabs);
    if (input) { sizeNoteTabInput(input); input.focus(); input.select(); }
  }
  // Restore the tab bar's horizontal scroll (see the capture above).
  tabs.scrollLeft = tabsScrollLeft;

  // The Files directory lists state.notes (Notes + Notebooks groups),
  // and every path that changes state.notes — create notebook/note,
  // delete, rename, arm-delete — renders this pane. Refresh the
  // directory here, once, so a new file shows immediately instead of
  // waiting for a full view re-render (reload / project switch).
  refreshFilesLists();

  renderNotebookBody();
  syncFloatChrome('notebook');
}

/* ---------------- Files directory ---------------- */

/* The Files panel (rightmost, hidden by default — same mechanics as the
   Chapters panel): its header carries the + ADD menu, its body is the
   file tree. Rebuilt when the shell renders; the list itself is
   re-filled by refreshFilesLists whenever the tree changes. */
function renderFilesPanel() {
  const aside = $('#files-aside', view);
  if (!aside) return;
  aside.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'files-head';
  const title = document.createElement('h2');
  title.textContent = 'Files';
  head.appendChild(title);
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.id = 'files-add-btn';
  addBtn.className = 'files-add-btn';
  addBtn.textContent = '+';
  addBtn.title = 'Add a note or notebook';
  addBtn.addEventListener('click', (e) => openAddMenu(e.currentTarget));
  head.appendChild(addBtn);
  head.appendChild(makePopoutButton('files'));
  aside.appendChild(head);
  const host = document.createElement('div');
  host.className = 'files-panel';
  host.id = 'files-panel';
  aside.appendChild(host);
  renderFilesList(host);
  syncFloatChrome('files');
}

/* Language tag for a notebook row: the + menu's create entries use the
   same words (Python / Java / JavaScript). Unknown metadata falls back
   to the raw value; null → no tag. */
const NB_LANG_TAG = { python: 'Python', java: 'Java', javascript: 'JavaScript' };

function filesSection(title) {
  const el = document.createElement('div');
  el.className = 'files-section';
  el.textContent = title;
  return el;
}

/* Files-directory rename (the tab rename's inline pattern, but the
   input lives in the Files row). Double-click the row name;
   Enter/blur commits, Escape cancels. The × mousedown suppresses the
   commit exactly like the tab ×, so a delete click drops the
   half-typed rename. Only the top-level Notes/Notebooks rows are
   renamable (notes.md never is); section notebooks live in Manage. */
let renamingFilesName = null;
let filesRenameSuppressed = false;
let filesRendering = false;

function enterFilesRename(name) {
  if (name === 'notes.md') return; // the Master is never renamed
  renamingFilesName = name;
  refreshFilesLists(); // focus + selection happen at the end of the render
}

function suppressFilesRenameCommit() {
  // Clicking the row's own × blurs the rename input; the delete intent
  // wins and the half-typed rename is dropped. The blur runs
  // synchronously inside this mousedown, so clear the flag next tick.
  filesRenameSuppressed = true;
  setTimeout(() => { filesRenameSuppressed = false; }, 0);
}

function cancelFilesRename(input) {
  renamingFilesName = null;
  input.dataset.done = '1';
  input.blur();
  refreshFilesLists();
}

async function commitFilesRename(oldName, input) {
  // Blur fired while the Files list is being re-rendered (the input is
  // destroyed by the rebuild): not a user commit — leave rename mode
  // alone so the re-render restores the input. A disconnected input is
  // the same case (blur from removal, not from the user).
  if (filesRendering || !input.isConnected) return;
  renamingFilesName = null;
  if (input.dataset.done) return;
  input.dataset.done = '1';
  if (filesRenameSuppressed) return; // the delete click owns the next render
  const name = input.value.trim();
  if (!name || name === oldName) { refreshFilesLists(); return; }
  // A rename keeps the file's kind: a notebook stays a notebook, a
  // markdown note stays a markdown note — the extension cannot change.
  const ext = oldName.toLowerCase().endsWith('.ipynb') ? '.ipynb' : '.md';
  if (!name.toLowerCase().endsWith(ext)) {
    refreshFilesLists();
    setSaveStatus(`Rename failed: the name must end with ${ext}.`, 'error');
    return;
  }
  if (state.notes.some((n) => n.name === name)) {
    refreshFilesLists();
    setSaveStatus(`Rename failed: ${name} already exists.`, 'error');
    return;
  }
  if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
  try {
    const data = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(oldName)}/rename`, 'POST', { name });
    applyNoteRename(oldName, name, data?.notesMd);
  } catch (err) {
    refreshFilesLists();
    setSaveStatus(`Rename failed: ${err.message}`, 'error');
    return;
  }
  // Status last: renderNotebookPane rebuilds the tab bar (and with it
  // #save-status), so a message set before the render would be wiped.
  renderNotebookPane();
  renderChapterPanel();
  renderLeftPreview();
  setSaveStatus(`Renamed to ${name}.`);
}

/* One directory row: the name opens the file (or focuses its tab), the
   tag names the kind (language / Master / Lab), and owned files get the
   two-click delete — the ONLY place a file can be deleted from.
   notes.md (Master) and labs never get a delete control. Renamable
   rows (top-level Notes/Notebooks, never notes.md) rename inline on
   double-click, like the tab rename. */
function filesRow({ label, title, tag, active, deletable, name, onOpen, renamable = false }) {
  const row = document.createElement('div');
  row.className = `files-row${active ? ' active' : ''}`;
  if (renamable && renamingFilesName === name) {
    // Rename mode (entered by double-click): a borderless input styled
    // exactly like the row label; Enter/blur commits, Escape cancels.
    // It grows with the name as you type.
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'files-row-input';
    input.value = name;
    input.title = 'Rename (Enter to confirm, Esc to cancel)';
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('input', () => sizeNoteTabInput(input));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { e.preventDefault(); cancelFilesRename(input); }
    });
    input.addEventListener('blur', () => commitFilesRename(name, input));
    row.appendChild(input);
  } else {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'files-row-name';
    btn.textContent = label;
    if (title) btn.title = title;
    else if (renamable) btn.title = 'Double-click to rename';
    btn.addEventListener('click', () => {
      // Double-click to rename, detected here (not via the dblclick
      // event — see makeDoubleClickTracker): the second click of a
      // double-click is what enters rename mode.
      if (renamable && isFilesDoubleClick(name)) { enterFilesRename(name); return; }
      onOpen();
    });
    row.appendChild(btn);
  }
  if (tag) {
    const t = document.createElement('span');
    t.className = 'files-tag';
    t.textContent = tag;
    row.appendChild(t);
  }
  if (deletable) {
    const del = document.createElement('span');
    del.className = `files-del${armedNoteDelete === name ? ' armed' : ''}`;
    del.textContent = armedNoteDelete === name ? 'Sure?' : '✕';
    del.title = armedNoteDelete === name ? 'Click again to confirm delete' : 'Delete this file';
    del.addEventListener('mousedown', () => suppressFilesRenameCommit());
    del.addEventListener('click', (e) => { e.stopPropagation(); armNoteDelete(name); });
    row.appendChild(del);
  }
  return row;
}

/* One section-notebook row: opens through the section API (the file
   lives under notes/sections/<section-id>/). Seeded Labs entries are
   NOT routed here — they keep the labs API rows in the Labs block.
   Delete lives in Manage only. */
function sectionNotebookRow(section, entry) {
  const isActive = state.activeTabKind === 'section' && state.activeSection
    && state.activeSection.sectionId === section.id && state.activeSection.name === entry.name;
  const lang = typeof entry.language === 'string' ? entry.language.toLowerCase() : '';
  return filesRow({
    label: labDisplayName(entry.name),
    title: `${section.name}/${entry.name}`,
    tag: NB_LANG_TAG[lang] || null,
    active: isActive,
    deletable: false,
    name: entry.name,
    onOpen: () => openSectionNotebook(section.id, entry.name),
  });
}

/* Copy a repo-relative path (e.g. data/names.txt) — the exact string to
   write in code. Clipboard API first; the textarea + execCommand route
   covers insecure contexts where it is unavailable. */
async function copyRepoFilePath(repoPath) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(repoPath);
    ok = true;
  } catch { /* fall through to the textarea route */ }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = repoPath;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  setSaveStatus(ok ? `Copied ${repoPath}` : `Could not copy ${repoPath}`, ok ? '' : 'error');
}

/* Files under a repo tree (recursively) — the count badge on a
   multi-repo group head. */
function repoFileCount(nodes) {
  return (nodes || []).reduce((n, c) => n
    + (c.kind === 'file' ? 1 : 0)
    + (c.children ? repoFileCount(c.children) : 0), 0);
}

/* One level of a repo tree: dirs are collapsible rows (▸/▾, indented by
   depth), files are plain rows whose click copies the repo-relative
   path. `key` prefixes the open-state keys so two repos never share one. */
function renderRepoFileNodes(list, key, nodes, depth) {
  (nodes || []).forEach((node) => {
    if (node.kind === 'dir') {
      const nodeKey = `${key}/${node.path}`;
      const open = !!state.repoFilesOpen[nodeKey];
      const row = filesRow({
        label: `${open ? '▾' : '▸'} ${node.name}`,
        title: node.path,
        active: false,
        deletable: false,
        name: node.path,
        onOpen: () => {
          state.repoFilesOpen[nodeKey] = !open;
          refreshFilesLists();
        },
      });
      row.style.setProperty('--files-depth', depth);
      list.appendChild(row);
      if (open) renderRepoFileNodes(list, key, node.children, depth + 1);
    } else {
      const row = filesRow({
        label: node.name,
        title: node.path,
        active: false,
        deletable: false,
        name: node.path,
        onOpen: () => copyRepoFilePath(node.path),
      });
      row.style.setProperty('--files-depth', depth);
      list.appendChild(row);
    }
  });
}

function renderFilesList(host) {
  // A rename in progress for a file that no longer exists (deleted
  // elsewhere) leaves rename mode instead of rendering a stale input.
  if (renamingFilesName && !state.notes.some((n) => n.name === renamingFilesName)) renamingFilesName = null;
  // The list is rebuilt below (innerHTML), which resets the panel's
  // vertical scroll to 0 — preserve it, or a double-click on a row in
  // a scrolled list lands its second click on a different row.
  const listScrollTop = host.scrollTop;
  filesRendering = true;
  host.innerHTML = '';
  const list = document.createElement('div');
  list.className = 'files-list';
  const mds = (state.notes || []).filter((n) => n.kind === 'md');
  if (mds.length) {
    list.appendChild(filesSection('Notes'));
    mds.forEach((n) => {
      list.appendChild(filesRow({
        label: n.name,
        tag: n.name === 'notes.md' ? 'Master' : null,
        active: state.activeTabKind === 'note' && state.activeNoteName === n.name,
        deletable: n.name !== 'notes.md',
        renamable: n.name !== 'notes.md',
        name: n.name,
        onOpen: () => openNoteFromDirectory(n.name),
      }));
    });
  }
  const nbs = (state.notes || []).filter((n) => n.kind === 'ipynb');
  if (nbs.length) {
    list.appendChild(filesSection('Notebooks'));
    nbs.forEach((n) => {
      list.appendChild(filesRow({
        label: n.name,
        tag: n.language ? (NB_LANG_TAG[String(n.language).toLowerCase()] || String(n.language)) : null,
        active: state.activeTabKind === 'note' && state.activeNoteName === n.name,
        deletable: true,
        renamable: true,
        name: n.name,
        onOpen: () => openNoteFromDirectory(n.name),
      }));
    });
  }
  // Labs: the seeded entries from the labs API (notes/labs/), plus the
  // user-added entries in the Labs section, which live under
  // notes/sections/labs/ and the labs API never sees. The Labs section
  // itself is not rendered as a group of its own below — its seeded
  // entries are already these rows.
  const labsSection = (state.sections || []).find((s) => s.id === 'labs');
  const labsAdded = (labsSection?.notebooks || [])
    .filter((e) => String(e.path || '').startsWith('notes/sections/'));
  if ((state.labs || []).length || labsAdded.length) {
    list.appendChild(filesSection('Labs'));
    state.labs.forEach((group) => {
      const files = Array.isArray(group.files) ? group.files : [];
      if (!files.length) return;
      const open = !!state.labsOpenChapters[group.chapter];
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'files-group-head';
      const headLabel = document.createElement('span');
      headLabel.textContent = `${open ? '▾' : '▸'} ${chapterDisplayName(group.chapter)}`;
      const headCount = document.createElement('span');
      headCount.className = 'files-count';
      headCount.textContent = String(files.length);
      head.append(headLabel, headCount);
      head.addEventListener('click', () => {
        state.labsOpenChapters[group.chapter] = !open;
        refreshFilesLists();
      });
      list.appendChild(head);
      if (open) {
        files.forEach((f) => {
          const isActive = state.activeTabKind === 'lab' && state.activeLab
            && state.activeLab.chapter === group.chapter && state.activeLab.name === f.name;
          list.appendChild(filesRow({
            label: labDisplayName(f.name),
            title: `${group.chapter}/${f.name}`,
            tag: 'Lab',
            active: isActive,
            deletable: false,
            name: f.name,
            onOpen: () => openLab(group.chapter, f.name),
          }));
        });
      }
    });
    labsAdded.forEach((f) => list.appendChild(sectionNotebookRow(labsSection, f)));
  }

  // Sections (course imports, e.g. the Karpathy project): one group per
  // section, its notebooks under it — chapter-grouped collapsibly when
  // entries carry a chapter (same shape as Manage), flat otherwise.
  // The Labs section is excluded here (see the Labs block above).
  (state.sections || []).filter((s) => s.id !== 'labs').forEach((section) => {
    const entries = Array.isArray(section.notebooks) ? section.notebooks : [];
    if (!entries.length) return;
    list.appendChild(filesSection(section.name));
    const byChapter = new Map();
    const flat = [];
    entries.forEach((e) => {
      if (e.chapter) {
        if (!byChapter.has(e.chapter)) byChapter.set(e.chapter, []);
        byChapter.get(e.chapter).push(e);
      } else flat.push(e);
    });
    [...byChapter.entries()].sort((a, b) => a[0].localeCompare(b[0])).forEach(([chapter, files]) => {
      if (!files.length) return;
      const open = !!state.labsOpenChapters[chapter];
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'files-group-head';
      const headLabel = document.createElement('span');
      headLabel.textContent = `${open ? '▾' : '▸'} ${chapterDisplayName(chapter)}`;
      const headCount = document.createElement('span');
      headCount.className = 'files-count';
      headCount.textContent = String(files.length);
      head.append(headLabel, headCount);
      head.addEventListener('click', () => {
        state.labsOpenChapters[chapter] = !open;
        refreshFilesLists();
      });
      list.appendChild(head);
      if (open) files.forEach((f) => list.appendChild(sectionNotebookRow(section, f)));
    });
    flat.forEach((f) => list.appendChild(sectionNotebookRow(section, f)));
  });

  // Repo files: the imported course repos (data/projects/<slug>/repo-files/).
  // One repo → its entries directly under the header; several repos →
  // one collapsible group per repo, closed by default. A file click
  // copies its repo-relative path, the exact string to write in code.
  const repos = state.repoFiles || [];
  if (repos.length) {
    list.appendChild(filesSection('Repo files'));
    repos.forEach((repo) => {
      const children = Array.isArray(repo.children) ? repo.children : [];
      if (repos.length === 1) {
        renderRepoFileNodes(list, repo.name, children, 0);
        return;
      }
      const open = !!state.repoFilesOpen[repo.name];
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'files-group-head';
      const headLabel = document.createElement('span');
      headLabel.textContent = `${open ? '▾' : '▸'} ${repo.name}`;
      const headCount = document.createElement('span');
      headCount.className = 'files-count';
      headCount.textContent = String(repoFileCount(children));
      head.append(headLabel, headCount);
      head.addEventListener('click', () => {
        state.repoFilesOpen[repo.name] = !open;
        refreshFilesLists();
      });
      list.appendChild(head);
      if (open) renderRepoFileNodes(list, repo.name, children, 1);
    });
    if (state.repoFilesTruncated) {
      const note = document.createElement('div');
      note.className = 'files-truncated';
      note.textContent = 'List truncated';
      list.appendChild(note);
    }
  }
  host.appendChild(list);
  filesRendering = false;
  // Restore the panel's vertical scroll (see the capture above).
  host.scrollTop = listScrollTop;
  // A rename in progress survives a re-render — put the focus back in
  // it, text selected.
  if (renamingFilesName) {
    const input = host.querySelector('.files-row-input');
    if (input) { sizeNoteTabInput(input); input.focus(); input.select(); }
  }
}

/* Re-fill every directory list in the DOM (the Files panel) without
   rebuilding the tab bar or the editor — used by the lab group toggle,
   so expanding a chapter never drops editor focus. */
function refreshFilesLists() {
  $$('.files-panel').forEach((host) => renderFilesList(host));
}

/* Open a file from the Files directory: add it to the open tabs (a
   closed tab re-opens), then load it — or do nothing when it is already
   the active tab. notes.md opens in the editor only via Manage → Edit:
   from here it shows in the left preview instead (loadNote handles that). */
async function openNoteFromDirectory(name) {
  if (state.activeTabKind === 'note' && state.activeNoteName === name) return;
  state.openNotes.add(name);
  persistWorkTabs();
  try {
    await loadNote(name);
  } catch (err) {
    state.openNotes.delete(name);
    persistWorkTabs();
    window.alert(`Could not open ${name}: ${err.message}`);
    return;
  }
  renderNotebookPane();
  renderChapterPanel();
}

/* ---------------- labs (v1.1) ---------------- */

/* "Chap01" -> "Chapter 1"; anything else is shown as-is. */
function chapterDisplayName(chapter) {
  const m = String(chapter ?? '').match(/(\d+)/);
  return m ? `Chapter ${Number(m[1])}` : String(chapter ?? '');
}

/* "1_1_BackgroundMathematics.ipynb" -> "1.1 Background Mathematics".
   Falls back to the raw name minus the extension (underscores to spaces). */
function labDisplayName(name) {
  const base = String(name ?? '').replace(/\.ipynb$/i, '');
  const m = base.match(/^(\d+)_(\d+)_(.+)$/);
  if (m) {
    const title = m[3].replace(/_/g, ' ')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim();
    return `${m[1]}.${m[2]} ${title}`;
  }
  return base.replace(/_/g, ' ');
}

/* The tab-bar + menu (AV TabContainer spirit: a bare + that opens a
   chooser): Note here, new markdown note, new notebooks — one per
   runnable language, since language is stored per notebook in metadata,
   so each kind is one click with no language prompt — and the lab index
   grouped by chapter with counts. Choosing a lab opens a new tab; the
   same lab twice focuses the existing tab. */
function openAddMenu(anchorBtn) {
  const reading = currentReadingPage();
  const readingKind = reading && reading.sourceId !== PAGE_ANCHOR_SOURCE_BOOK
    ? String((state.materials || []).find((m) => m.id === reading.sourceId)?.kind || '').toLowerCase()
    : null;
  const pageLabel = reading
    ? `Note here — at ${readingKind === 'slides' ? `slide ${reading.page}` : `p. ${reading.page}`}`
    : 'Note here — at current page';
  const menu = document.createElement('div');
  menu.className = 'floating-menu add-menu';
  const addSection = (title) => {
    const h = document.createElement('div');
    h.className = 'menu-section';
    h.textContent = title;
    menu.appendChild(h);
  };
  const addItem = ({ label, ext = '', disabled = false, hint = '', onClick }) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'menu-item';
    b.disabled = disabled;
    const l = document.createElement('span');
    l.textContent = label;
    const e = document.createElement('span');
    e.className = 'menu-ext';
    e.textContent = ext;
    b.append(l, e);
    if (hint) b.title = hint;
    b.addEventListener('click', () => { closeFloatingMenu(); onClick(); });
    menu.appendChild(b);
  };
  addSection('Add');
  addItem({
    label: pageLabel,
    disabled: !reading,
    hint: reading
      ? 'Anchor a note under the current chapter in notes.md'
      : 'No page here — switch to the PDF or Slides tab to anchor a note',
    onClick: addNoteAtCurrentPage,
  });
  addItem({ label: 'Markdown note', ext: '.md', onClick: createMdNote });
  addItem({ label: 'IPython notebook', ext: 'Python', onClick: () => createIpynbNote('python') });
  addItem({ label: 'Java notebook', ext: 'Java', onClick: () => createIpynbNote('java') });
  addItem({ label: 'JavaScript notebook', ext: 'JavaScript', onClick: () => createIpynbNote('javascript') });
  if (state.labs.length) {
    addSection('Labs');
    state.labs.forEach((group) => {
      const files = Array.isArray(group.files) ? group.files : [];
      if (!files.length) return;
      const open = !!state.labsOpenChapters[group.chapter];
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'menu-group-head';
      const headLabel = document.createElement('span');
      headLabel.textContent = `${open ? '▾' : '▸'} ${chapterDisplayName(group.chapter)}`;
      const headCount = document.createElement('span');
      headCount.className = 'menu-count';
      headCount.textContent = String(files.length);
      head.append(headLabel, headCount);
      head.addEventListener('click', () => {
        state.labsOpenChapters[group.chapter] = !open;
        closeFloatingMenu();
        openAddMenu(anchorBtn);
      });
      menu.appendChild(head);
      if (open) {
        files.forEach((f) => {
          const isOpen = state.labTabs.some((t) => t.chapter === group.chapter && t.name === f.name);
          const isActive = state.activeTabKind === 'lab' && state.activeLab
            && state.activeLab.chapter === group.chapter && state.activeLab.name === f.name;
          addItem({
            label: `${isOpen ? '● ' : ''}${labDisplayName(f.name)}`,
            ext: isActive ? 'active' : '',
            onClick: () => openLab(group.chapter, f.name),
          });
        });
      }
    });
  }
  showFloatingMenu(anchorBtn, menu);
}


/* Open a lab as a notebook tab (same rendering + ▶ Run path as note
   notebooks). Only this lab becomes a tab — the rest stay listed. */
async function openLab(chapter, name) {
  const existing = state.labTabs.find((t) => t.chapter === chapter && t.name === name);
  if (!existing) state.labTabs.push({ chapter, name });
  try {
    await loadLab(chapter, name);
  } catch (err) {
    window.alert(`Could not open this lab: ${err.message}`);
    return;
  }
  renderNotebookPane();
  renderChapterPanel();
}

async function loadLab(chapter, name) {
  // Leaving the current notebook: record the cell he is on before the
  // new one replaces it (the DOM still shows the old notebook here).
  saveNotebookPositionNow();
  cancelNbPositionSave();
  const slug = state.project.slug;
  // Same activation token as loadNote: last requested wins.
  const token = ++activationSeq;
  const data = await apiGet(`/api/projects/${encodeURIComponent(slug)}/labs/${encodeURIComponent(chapter)}/${encodeURIComponent(name)}`);
  if (token !== activationSeq) return; // superseded by a newer activation
  // Same shape as GET notes/:name ({name, content}); tolerate a bare
  // notebook object too.
  let content;
  if (typeof data === 'string') content = data;
  else if (data && typeof data.content === 'string') content = data.content;
  else if (data && Array.isArray(data.cells)) content = JSON.stringify(data);
  else content = '';
  state.activeTabKind = 'lab';
  state.activeLab = { chapter, name };
  state.activeSection = null;
  state.activeNoteName = name;
  state.activeNoteKind = 'ipynb';
  state.activeNoteContent = content;
  state.activeNotebook = null;
  try { state.activeNotebook = JSON.parse(content || '{"cells":[]}'); }
  catch { state.activeNotebook = { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }; }
  if (!Array.isArray(state.activeNotebook.cells)) state.activeNotebook.cells = [];
  state.headings = headingsFromNotebook(state.activeNotebook);
  resetExecCounter();
  // A genuine open: renderIpynbBody returns to the cell he was on.
  pendingNbPositionKey = notebookKey();
  persistWorkTabs(); // the active tab changed
}

/* Flush the active editor's pending work before its tab closes: a
   debounced markdown save, or an open notebook cell session. A markdown
   cell's editor only copies its text into the cell on Done — a close
   must copy it first, or the typed text would be dropped with the tab.
   Blur already flushed most of this (code cells save on blur, the md
   editor schedules a save on blur); this covers the rest, and the saves
   are idempotent. */
async function flushActiveNoteEdits() {
  if (!state.activeNoteName) return;
  if (state.activeNoteKind === 'md') {
    if (state.saveTimer) { clearTimeout(state.saveTimer); state.saveTimer = null; }
    await saveActiveMdNote(false);
    return;
  }
  if (state.activeNoteKind === 'ipynb' && state.activeNotebook) {
    const body = $('#notebook-body', view);
    if (body) {
      body.querySelectorAll('[data-md-editor]:not([hidden]) textarea').forEach((ta) => {
        const cell = state.activeNotebook.cells?.[Number(ta.dataset.cellIdx)];
        if (!cell) return;
        setNbCellSource(cell, ta.value);
        commitNbEdit(cell);
      });
    }
    commitAllNbEdits();
    await saveNotebook();
  }
}

/* After the active tab closes (or its file is deleted): activate the
   first remaining open tab — an owned note first, else a lab, else a
   section notebook — or clear the pane when none is open. */
async function activateFallbackTab() {
  const def = defaultEditorNote();
  if (def) {
    try { await loadNote(def.name); return; } catch { /* fall through */ }
  }
  const lab = (state.labTabs || [])[0];
  if (lab) {
    try { await loadLab(lab.chapter, lab.name); return; } catch { /* fall through */ }
  }
  const sec = (state.sectionTabs || [])[0];
  if (sec) {
    try { await loadSectionNotebook(sec.sectionId, sec.name); return; } catch { /* fall through */ }
  }
  clearActiveNote();
  persistWorkTabs(); // no tab left: active is now null, and that must stick
}

/* Close (hide) an owned note's tab: the file stays on disk and re-opens
   from Files. The active tab's pending edits flush first, so closing
   never loses typed text. */
async function closeNoteTab(name) {
  const wasActive = state.activeTabKind === 'note' && state.activeNoteName === name;
  if (wasActive) await flushActiveNoteEdits();
  if (name === 'notes.md') state.notesMdEditing = false; // the Edit session ends with the tab
  state.openNotes.delete(name);
  persistWorkTabs();
  if (!wasActive) { renderNotebookPane(); return; }
  await activateFallbackTab();
  renderNotebookPane();
  renderChapterPanel();
}

/* Close a lab tab: only hides it — the lab file stays on disk and
   re-opens from the Labs picker or the Files directory. */
async function closeLabTab(lab) {
  state.labTabs = state.labTabs.filter(
    (t) => !(t.chapter === lab.chapter && t.name === lab.name));
  persistWorkTabs(); // the tab set changed
  const wasActive = state.activeTabKind === 'lab' && state.activeLab
    && state.activeLab.chapter === lab.chapter && state.activeLab.name === lab.name;
  if (!wasActive) { renderNotebookPane(); return; }
  await flushActiveNoteEdits();
  await activateFallbackTab();
  renderNotebookPane();
  renderChapterPanel();
}

/* Open a static notebook from a section as a tab (like openLab): the
   section tab is session-only, like a lab tab — the file stays on disk
   and re-opens from the Management page. */
async function openSectionNotebook(sectionId, name) {
  const existing = state.sectionTabs.find((t) => t.sectionId === sectionId && t.name === name);
  if (!existing) state.sectionTabs.push({ sectionId, name });
  try {
    await loadSectionNotebook(sectionId, name);
  } catch (err) {
    window.alert(`Could not open this notebook: ${err.message}`);
    return;
  }
  renderNotebookPane();
  renderChapterPanel();
}

async function loadSectionNotebook(sectionId, name) {
  // Leaving the current notebook: record the cell he is on before the
  // new one replaces it (the DOM still shows the old notebook here).
  saveNotebookPositionNow();
  cancelNbPositionSave();
  const slug = state.project.slug;
  // Same activation token as loadNote/loadLab: last requested wins.
  const token = ++activationSeq;
  const data = await apiGet(`/api/projects/${encodeURIComponent(slug)}/sections/${encodeURIComponent(sectionId)}/notebooks/${encodeURIComponent(name)}`);
  if (token !== activationSeq) return; // superseded by a newer activation
  // Same shape as GET labs/:chapter/:name ({name, path, content}).
  let content;
  if (typeof data === 'string') content = data;
  else if (data && typeof data.content === 'string') content = data.content;
  else if (data && Array.isArray(data.cells)) content = JSON.stringify(data);
  else content = '';
  state.activeTabKind = 'section';
  state.activeLab = null;
  state.activeSection = { sectionId, name, path: (data && data.path) || '' };
  state.activeNoteName = name;
  state.activeNoteKind = 'ipynb';
  state.activeNoteContent = content;
  state.activeNotebook = null;
  try { state.activeNotebook = JSON.parse(content || '{"cells":[]}'); }
  catch { state.activeNotebook = { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }; }
  if (!Array.isArray(state.activeNotebook.cells)) state.activeNotebook.cells = [];
  state.headings = headingsFromNotebook(state.activeNotebook);
  resetExecCounter();
  // A genuine open: renderIpynbBody returns to the cell he was on.
  pendingNbPositionKey = notebookKey();
  persistWorkTabs(); // the active tab changed
}

/* Close a section tab: only hides it — the notebook stays on disk and
   re-opens from its section on the Management page. */
async function closeSectionTab(sectionTab) {
  state.sectionTabs = state.sectionTabs.filter(
    (t) => !(t.sectionId === sectionTab.sectionId && t.name === sectionTab.name));
  persistWorkTabs(); // the tab set changed
  const wasActive = state.activeTabKind === 'section' && state.activeSection
    && state.activeSection.sectionId === sectionTab.sectionId && state.activeSection.name === sectionTab.name;
  if (!wasActive) { renderNotebookPane(); return; }
  await flushActiveNoteEdits();
  await activateFallbackTab();
  renderNotebookPane();
  renderChapterPanel();
}

/* Add a note anchored at the page being read: insert the anchor comment
   under the current chapter's ## heading in notes.md (end of the section;
   create the heading if missing — same rule as Ask AI Apply). notes.md is
   read-only, so nothing opens in the editor: the anchor is filed by the
   API and the left preview refreshes to show it. */
/* The notes.md heading for the chapter being read now — the heading the
   chapter actually files under, resolved through matchHeading against the
   master's headings — plus the `<!-- p. N -->` chapter-start line used
   when that heading has to be created. */
function currentChapterHeading() {
  const ch = activeOutlineChapter();
  const title = ch ? ch.title : 'AI notes';
  const hit = matchHeading(title, notesMdHeadings());
  return { heading: hit ? hit.text : title, headingAnchor: chapterPageAnchor(ch) };
}

/* "Note here": create a real anchored note. The anchor is set AT CREATION
   to the current reading position (page/slide + source): the new .md file
   is created, a linked anchor entry is filed under the current chapter in
   notes.md, and the note opens as a tab. An existing name links the anchor
   to that file instead — that is how a second anchor from another chapter
   lands on the same note. Cancel the name prompt: nothing is written.
   Video/YouTube sources have no reading position, so the menu item stays
   disabled there (see openAddMenu). */
async function addNoteAtCurrentPage() {
  const reading = currentReadingPage();
  if (!reading) return;
  const { heading, headingAnchor } = currentChapterHeading();
  const base = String(heading).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'note';
  const name = window.prompt('New note name (ends with .md):',
    firstFreeName(state.notes.map((n) => n.name), base, '.md'));
  if (!name) return; // cancelled — clean abort, nothing written
  const clean = name.trim().endsWith('.md') ? name.trim() : `${name.trim()}.md`;
  if (!state.notes.some((n) => n.name === clean)) {
    try {
      await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(clean)}`,
        'PUT', { content: `# ${clean.replace(/\.md$/, '')}\n` });
    } catch (err) {
      window.alert(`Could not create the note: ${err.message}`);
      return;
    }
    state.notes.push({ name: clean, kind: 'md' });
    state.openNotes.add(clean);
    persistWorkTabs();
  }
  let added = true;
  try {
    const data = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/note-links`,
      'POST', { note: clean, page: reading.page, sourceId: reading.sourceId, heading, headingAnchor });
    if (data && typeof data.notesMd === 'string') syncNotesMdCache(data.notesMd);
    added = data ? data.added !== false : true;
  } catch (err) {
    window.alert(`Could not anchor the note: ${err.message}`);
    // The file exists even when the link failed — open it so the user can
    // anchor it from the editor's anchor control instead.
  }
  try {
    await loadNote(clean);
  } catch (err) {
    window.alert(`Could not open ${clean}: ${err.message}`);
  }
  renderNotebookPane();
  renderChapterPanel();
  renderLeftPreview();
  const material = reading.sourceId === PAGE_ANCHOR_SOURCE_BOOK
    ? null
    : (state.materials || []).find((m) => m.id === reading.sourceId) || null;
  setSaveStatus(added
    ? `Note ${clean} anchored at ${anchorChipLabel(reading, material)} in notes.md.`
    : `${clean} is already anchored here.`);
}

/* Note-link entries pointing at one note file, from the notes.md cache
   (fetched once when the cache is empty). notes.md is the single source of
   truth; the note file itself holds no anchor data. */
async function noteLinkEntries(noteName) {
  let text = state.notesMdContent;
  if (text == null) {
    try {
      const data = await apiGet(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/notes.md`);
      text = typeof data === 'string' ? data : (data.content ?? '');
      syncNotesMdCache(text);
    } catch {
      return [];
    }
  }
  return parsePageAnchors(text).filter((a) => a.note === noteName);
}

/* The anchor control under the quick-actions row of a markdown-note
   editor: every notes.md entry pointing at THIS note (page + source, with
   × to remove and ↻ to re-point at the current page) plus "+ Anchor at
   current page". Mutations go through the note-links API; the response
   carries the new notes.md text, so the cache, the left preview and the
   chapter panel stay in step. Labels only, no prose. */
async function renderAnchorControl() {
  const host = $('#md-anchor-control', view);
  if (!host) return;
  const noteName = state.activeNoteName;
  if (state.activeTabKind !== 'note' || state.activeNoteKind !== 'md' || !noteName) return;
  // notes.md has no Anchors control: it IS the filing home — its own
  // headings carry the anchor lines, and re-pointing them from here would
  // be self-referential.
  if (noteName === 'notes.md') { host.innerHTML = ''; return; }
  const entries = await noteLinkEntries(noteName);
  if (state.activeNoteName !== noteName || !$('#md-anchor-control', view)) return; // tab moved on
  const reading = currentReadingPage();
  const rows = entries.map((a) => {
    const material = a.sourceId === PAGE_ANCHOR_SOURCE_BOOK
      ? null
      : (state.materials || []).find((m) => m.id === a.sourceId) || null;
    return `<span class="anchor-entry"><span class="anchor-entry-label">${esc(anchorChipLabel(a, material))}</span><button type="button" class="anchor-entry-btn" data-page="${a.page}" data-source="${esc(a.sourceId)}" data-anchor-repoint ${reading ? '' : 'disabled'} title="Move this anchor to the current page">↻</button><button type="button" class="anchor-entry-btn" data-page="${a.page}" data-source="${esc(a.sourceId)}" data-anchor-remove title="Remove this anchor">×</button></span>`;
  }).join('');
  host.innerHTML = `<span class="md-anchor-label">Anchors</span>${rows}<button type="button" class="anchor-add-btn" data-anchor-add ${reading ? '' : 'disabled'} title="Anchor this note at the current page">+ Anchor at current page</button>`;
}

async function onAnchorControlClick(e) {
  const noteName = state.activeNoteName;
  if (!noteName) return;
  const addBtn = e.target.closest('[data-anchor-add]');
  const rmBtn = e.target.closest('[data-anchor-remove]');
  const rpBtn = e.target.closest('[data-anchor-repoint]');
  if (!addBtn && !rmBtn && !rpBtn) return;
  const reading = currentReadingPage();
  const slug = encodeURIComponent(state.project.slug);
  try {
    if (addBtn) {
      if (!reading) return;
      const { heading, headingAnchor } = currentChapterHeading();
      const data = await apiJson(`/api/projects/${slug}/note-links`, 'POST',
        { note: noteName, page: reading.page, sourceId: reading.sourceId, heading, headingAnchor });
      if (data && typeof data.notesMd === 'string') syncNotesMdCache(data.notesMd);
      if (data && data.added === false) setSaveStatus('This note is already anchored here.');
    } else if (rmBtn) {
      const data = await apiJson(`/api/projects/${slug}/note-links/remove`, 'POST',
        { note: noteName, page: Number(rmBtn.dataset.page), sourceId: rmBtn.dataset.source });
      if (data && typeof data.notesMd === 'string') syncNotesMdCache(data.notesMd);
    } else {
      if (!reading) return;
      const { heading, headingAnchor } = currentChapterHeading();
      const data = await apiJson(`/api/projects/${slug}/note-links/repoint`, 'POST', {
        note: noteName,
        from: { page: Number(rpBtn.dataset.page), sourceId: rpBtn.dataset.source },
        to: { page: reading.page, sourceId: reading.sourceId, heading, headingAnchor },
      });
      if (data && typeof data.notesMd === 'string') syncNotesMdCache(data.notesMd);
    }
  } catch (err) {
    setSaveStatus(`Anchor change failed: ${err.message}`, 'error');
    return;
  }
  renderAnchorControl();
  renderChapterPanel();
  renderLeftPreview();
}

function setSaveStatus(text, cls = '') {
  const el = $('#save-status', view);
  if (el) { el.textContent = text; el.className = `save-status ${cls}`.trim(); }
}

/* Today's date as YYYY-MM-DD on the Vancouver day. */
function vancouverDateStr(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

/* Insert a quick-action snippet at the editor cursor (see
   mdQuickActions.js). document.execCommand('insertText') keeps the
   insertion as one native undo step, so Ctrl/Cmd+Z takes it back; the
   input event it fires drives the autosave + live preview like typing. */
function insertMdQuickAction(ta, action, override = {}) {
  if (!ta) return;
  const start = ta.selectionStart ?? 0;
  const end = ta.selectionEnd ?? start;
  const opts = {};
  if (action === 'date') opts.date = vancouverDateStr();
  if (action === 'anchor') {
    if (override.anchor) {
      opts.anchor = override.anchor;
    } else {
      const reading = currentReadingPage();
      if (!reading) {
        setSaveStatus('No page to anchor to — open the book or a deck first.');
        return;
      }
      opts.anchor = formatPageAnchor(reading);
    }
  }
  let snip;
  try {
    snip = mdQuickSnippet(action, ta.value.slice(0, start), ta.value.slice(end), opts);
  } catch (err) {
    setSaveStatus(err.message, 'error');
    return;
  }
  ta.focus();
  ta.setSelectionRange(start, end);
  const done = document.execCommand('insertText', false, snip.text);
  if (!done) {
    ta.setRangeText(snip.text, start, end, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.setSelectionRange(start + snip.selStart, start + snip.selEnd);
  ta.focus();
}

/* Paste a screenshot into the markdown editor: the image uploads first
   (notes/assets/, content-hash named), then a small popup near the cursor
   offers [Append to note] (the reference at the END of the note) or
   [Copy markdown] (the `![...](assets/...)` code, shown so it can be
   copied by hand too). Nothing is inserted until he picks one — dismissing
   (Esc / click elsewhere / ×) inserts nothing, and the already-uploaded
   file stays in notes/assets/ as an orphan (harmless; a re-paste of the
   same screenshot reuses the same hash-named file). Text pastes have no
   image item and fall through to the default paste untouched. */
async function handleMdEditorPaste(ta, e) {
  const item = [...(e.clipboardData?.items || [])]
    .find((it) => it.type && it.type.startsWith('image/'));
  if (!item) return;
  e.preventDefault();
  const file = item.getAsFile();
  if (!file) return;
  setSaveStatus('Uploading image…');
  let dataUrl;
  try {
    dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error('could not read the image'));
      r.readAsDataURL(file);
    });
  } catch (err) {
    setSaveStatus(`Could not paste image: ${err.message}`, 'error');
    return;
  }
  await uploadImageAndShowMenu(ta, dataUrl, 'Could not paste image');
}

/* Upload an image data URL to notes/assets/ (content-hash named, deduped
   like a paste) and show the paste-image popup with its markdown code.
   Shared by paste, the Screenshot button and the file picker — one upload
   path, one popup. Returns the upload record, or null on failure (the
   status line already says what went wrong). */
async function uploadImageAndShowMenu(ta, dataUrl, errLabel) {
  let uploaded;
  try {
    uploaded = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/assets`,
      'POST', { dataUrl });
  } catch (err) {
    setSaveStatus(`${errLabel}: ${err.message}`, 'error');
    return null;
  }
  setSaveStatus('Image uploaded.');
  showPasteImageMenu(ta, imageMarkdownRef(uploaded.fileName));
  return uploaded;
}

/* Shared by whole-page capture and region select: resolve the capturable
   canvas for the current left tab and wait for pdf.js to finish painting
   it. Returns { canvas, container }, or null after setting a status hint
   (no page / still loading — never a blank capture). */
async function getRenderedPageCanvas() {
  const target = resolveScreenshotTarget({
    kind: state.project?.kind,
    leftTab: state.leftTab,
    pdfPage: currentPdfPage(),
    deckPage: currentDeckPage(),
    hasPdfContainer: !!state.pdfContainer,
    hasDeckContainer: !!state.deckContainer,
  });
  if (target.error) {
    setSaveStatus('No page to capture — open a PDF page or slide first.');
    return null;
  }
  const container = target.container === 'deck' ? state.deckContainer : state.pdfContainer;
  // The canvas exists in the DOM while pdf.js is still painting it, so a
  // capture taken the instant a page/slide appears would read back blank
  // white. Wait briefly for the finished-render flag (covers a tab switch
  // or a scroll straight onto an unrendered page); if the page still
  // hasn't finished, say so instead of uploading a blank image.
  const holderSel = pageHolderSelector(target.page);
  const holder = () => container?.querySelector(holderSel);
  let rendered = false;
  for (let i = 0; i < 20 && !rendered; i++) {
    if (holder()?.dataset.renderDone) { rendered = true; break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!rendered) {
    setSaveStatus(holder()
      ? 'Page still loading — try again in a moment.'
      : 'No page to capture — open a PDF page or slide first.');
    return null;
  }
  const canvas = container?.querySelector(pageCanvasSelector(target.page));
  if (!canvas || !canvas.width || !canvas.height) {
    setSaveStatus('No page to capture — open a PDF page or slide first.');
    return null;
  }
  return { canvas, container };
}

/* Crop one rectangle out of a rendered page canvas as a PNG data URL. */
function cropCanvasToDataUrl(canvas, { sx, sy, sw, sh }) {
  const out = document.createElement('canvas');
  out.width = sw;
  out.height = sh;
  out.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return out.toDataURL('image/png');
}

/* The editable markdown note's textarea, or null when no editable note is
   open (a notebook tab, or the notes.md-only empty state). The top-bar
   Screenshot button is global, so it resolves this at capture time, not
   at click time. */
function activeMdEditor() {
  return $('#md-editor', view) ?? null;
}

/* Screenshot callers pass either the editor textarea or a getter for it
   (the top-bar button resolves the open note at capture time). */
function resolveNoteTa(ta) {
  return typeof ta === 'function' ? ta() : ta;
}

/* Top-bar Screenshot: the button is global, so make sure there is a page
   to capture before entering region select — show the reading pane if a
   layout hid it, and move off the Markdown preview tab onto a PDF/slide
   tab when the project has one. Only a project with no capturable
   material at all still ends in the "No page to capture" hint. */
async function onTopbarScreenshot() {
  if (!state.panels.reading) {
    updatePanels({ ...state.panels, reading: true });
  }
  if (String(state.project?.kind || '').toLowerCase() === 'pdf'
    && state.leftTab !== 'pdf' && state.leftTab !== 'slides') {
    if (state.pdfContainer) setLeftTab('pdf');
    else if (state.deckContainer) setLeftTab('slides');
  }
  await enterRegionSelect(() => activeMdEditor());
}

/* Screenshot button (main click): macOS-style region select. A
   translucent overlay covers the reading pane; drag to draw the region,
   release to capture just that part of the current PDF page / deck
   slide (the canvas the reader already rendered — never re-rendered or
   re-fetched). The cropped PNG uploads through the same assets endpoint
   as paste, then shows the same popup (Append to note / Copy markdown).
   Esc, or a click without dragging, cancels — nothing uploaded. A
   selection outside the page, or too small, shows a status hint and
   uploads nothing. When the left pane shows no page canvas (video,
   YouTube, a Google Slides iframe, the Markdown preview tab, a page not
   rendered yet), a status hint and nothing else. */
async function enterRegionSelect(ta) {
  const got = await getRenderedPageCanvas();
  if (!got) return;
  const { canvas, container } = got;
  const paneRect = container.getBoundingClientRect();
  if (!paneRect.width || !paneRect.height) {
    setSaveStatus('No page to capture — open a PDF page or slide first.');
    return;
  }
  const overlay = document.createElement('div');
  overlay.className = 'screenshot-select-overlay';
  overlay.style.left = `${paneRect.left}px`;
  overlay.style.top = `${paneRect.top}px`;
  overlay.style.width = `${paneRect.width}px`;
  overlay.style.height = `${paneRect.height}px`;
  overlay.innerHTML = `<div class="screenshot-select-hint">Drag to select a region — Esc to cancel</div>`;
  const rectEl = document.createElement('div');
  rectEl.className = 'screenshot-select-rect';
  rectEl.hidden = true;
  document.body.append(overlay, rectEl);
  let start = null;
  let sel = null;
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    rectEl.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    start = { x: e.clientX, y: e.clientY };
    sel = null;
    rectEl.hidden = true;
    try { overlay.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  overlay.addEventListener('pointermove', (e) => {
    if (!start) return;
    sel = normalizeSelectionRect(start.x, start.y, e.clientX, e.clientY);
    rectEl.hidden = false;
    rectEl.style.left = `${sel.x}px`;
    rectEl.style.top = `${sel.y}px`;
    rectEl.style.width = `${sel.width}px`;
    rectEl.style.height = `${sel.height}px`;
  });
  const finish = async () => {
    if (!start) return;
    start = null;
    if (!sel || isClickSelection(sel)) { close(); return; } // a click, not a drag
    // Re-measure the canvas at release: the pane may have scrolled
    // mid-drag, and the crop maps viewport coordinates to pixels.
    const crop = cropRegionToCanvas({
      canvasRect: canvas.getBoundingClientRect(),
      canvasWidth: canvas.width, canvasHeight: canvas.height, sel,
    });
    close();
    if (crop.error === 'outside') {
      setSaveStatus('Selection is outside the page — drag inside the page.');
      return;
    }
    if (crop.error === 'too-small') {
      setSaveStatus('Selection too small — drag a larger region.');
      return;
    }
    let dataUrl;
    try {
      dataUrl = cropCanvasToDataUrl(canvas, crop);
    } catch {
      setSaveStatus('Could not capture this region.', 'error');
      return;
    }
    setSaveStatus('Uploading image…');
    await uploadImageAndShowMenu(resolveNoteTa(ta), dataUrl, 'Could not upload screenshot');
  };
  overlay.addEventListener('pointerup', finish);
  overlay.addEventListener('pointercancel', close);
}

/* The Screenshot chevron: "Choose image file…" — pick an existing PNG or
   JPEG from disk instead of capturing the current page; same upload +
   popup afterwards. */
function openScreenshotMenu(anchorBtn, ta) {
  if (floatingMenu?.anchor === anchorBtn) { closeFloatingMenu(); return; }
  const el = document.createElement('div');
  el.className = 'floating-menu impression-menu';
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', 'Screenshot options');
  el.innerHTML = `<button type="button" class="impression-row" data-screenshot-file role="menuitem">
      <span class="impression-label">Choose image file…</span></button>`;
  el.addEventListener('click', (e) => {
    if (!e.target.closest('[data-screenshot-file]')) return;
    closeFloatingMenu();
    openScreenshotFilePicker(ta);
  });
  showFloatingMenu(anchorBtn, el);
}

/* File picker behind the Screenshot chevron (same pattern as ＋ Add
   material): PNG/JPEG only; the server rejects anything else with a 400,
   surfaced here as a status error. Cancelling the picker does nothing. */
function openScreenshotFilePicker(ta) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    if (!/^image\/(png|jpe?g)$/.test(file.type || '')) {
      setSaveStatus('Choose a PNG or JPEG image.', 'error');
      return;
    }
    setSaveStatus('Uploading image…');
    let dataUrl;
    try {
      dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(new Error('could not read the image'));
        r.readAsDataURL(file);
      });
    } catch (err) {
      setSaveStatus(`Could not upload image: ${err.message}`, 'error');
      return;
    }
    await uploadImageAndShowMenu(resolveNoteTa(ta), dataUrl, 'Could not upload image');
  });
  input.click();
}

let pasteImageMenu = null;

function closePasteImageMenu() {
  if (!pasteImageMenu) return;
  pasteImageMenu.el.remove();
  document.removeEventListener('pointerdown', pasteImageMenu.onOutside, true);
  document.removeEventListener('keydown', pasteImageMenu.onKey, true);
  pasteImageMenu = null;
}

/* Caret position in viewport coordinates, via a mirror div (same font,
   padding, width as the textarea, text up to the caret + a marker span).
   Used to put the paste popup next to where he is typing. */
function textareaCaretPos(ta) {
  const rect = ta.getBoundingClientRect();
  const cs = getComputedStyle(ta);
  const div = document.createElement('div');
  div.style.position = 'absolute';
  div.style.visibility = 'hidden';
  div.style.whiteSpace = 'pre-wrap';
  div.style.wordWrap = 'break-word';
  div.style.width = `${ta.clientWidth}px`;
  div.style.font = cs.font;
  div.style.padding = cs.padding;
  div.style.border = cs.border;
  div.style.lineHeight = cs.lineHeight;
  div.style.letterSpacing = cs.letterSpacing;
  div.textContent = ta.value.slice(0, ta.selectionStart ?? 0);
  const marker = document.createElement('span');
  marker.textContent = '\u200b';
  div.appendChild(marker);
  document.body.appendChild(div);
  const x = rect.left + marker.offsetLeft - ta.scrollLeft;
  const y = rect.top + marker.offsetTop - ta.scrollTop;
  div.remove();
  return { x, y };
}

/* The paste-image popup: the markdown code (selected), Append to note /
   Copy markdown / ×. `ta` may be null when the image came from the
   top-bar Screenshot button with no editable note open — then there is
   nothing to append to: Append is disabled with a one-line hint, and
   Copy still works. Positioned near the caret when there is one, else
   top-right under the top bar. */
function showPasteImageMenu(ta, code) {
  closePasteImageMenu();
  const canAppend = !!ta && ta.isConnected;
  const el = document.createElement('div');
  el.className = 'floating-menu paste-image-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = `
    <input type="text" class="paste-image-code" readonly value="${esc(code)}" aria-label="Markdown for the pasted image">
    <div class="paste-image-actions">
      <button type="button" data-paste-action="append" ${canAppend ? '' : 'disabled'}>Append to note</button>
      <button type="button" data-paste-action="copy">Copy markdown</button>
      <button type="button" class="paste-image-close" data-paste-action="close" aria-label="Close">×</button>
    </div>
    ${canAppend ? '' : '<div class="paste-image-hint">Open a note to append</div>'}`;
  document.body.appendChild(el);
  // Near the caret, clamped to the viewport (below the line, or above it
  // when there is no room below); top-right under the top bar when there
  // is no editor caret to anchor to.
  const pos = canAppend ? textareaCaretPos(ta) : { x: window.innerWidth - 340, y: 56 };
  const mw = el.offsetWidth;
  const mh = el.offsetHeight;
  let left = Math.min(pos.x, window.innerWidth - mw - 8);
  left = Math.max(8, left);
  let top = pos.y + 24;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, pos.y - mh - 4);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  const codeInput = $('.paste-image-code', el);
  codeInput.addEventListener('click', () => codeInput.select());
  codeInput.addEventListener('focus', () => codeInput.select());
  const onOutside = (e) => { if (!el.contains(e.target)) closePasteImageMenu(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closePasteImageMenu(); } };
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  pasteImageMenu = { el, onOutside, onKey };
  el.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-paste-action]');
    if (!btn) return;
    const action = btn.dataset.pasteAction;
    if (action === 'close') { closePasteImageMenu(); return; }
    if (action === 'copy') {
      try {
        await navigator.clipboard.writeText(code);
        setSaveStatus('Markdown copied.');
        closePasteImageMenu();
      } catch {
        setSaveStatus('Copy failed — select the code above.', 'error');
      }
      return;
    }
    if (action === 'append') {
      if (!canAppend) return;
      closePasteImageMenu();
      appendImageToNote(ta, code);
    }
  });
  codeInput.focus();
  codeInput.select();
}

/* Append the image reference at the END of the note (one native undo
   step, so Ctrl/Cmd+Z takes it back; the input event it fires drives the
   autosave + live preview like typing). */
function appendImageToNote(ta, code) {
  const edit = appendImageEdit(ta.value, code);
  ta.focus();
  ta.setSelectionRange(edit.start, edit.end);
  const done = document.execCommand('insertText', false, edit.text);
  if (!done) {
    ta.setRangeText(edit.text, edit.start, edit.end, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.focus();
  setSaveStatus('Image appended to note.');
}

/* The Page anchor dropdown: pages/slides looked at in the last 5 minutes,
   most recent first. Clicking one inserts THAT anchor at the cursor; the
   main Page anchor button still inserts the current page. With no recent
   page at all, the menu says so instead of offering anything. */
function openAnchorImpressionsMenu(anchorBtn, ta) {
  if (floatingMenu?.anchor === anchorBtn) { closeFloatingMenu(); return; }
  const now = Date.now();
  const entries = recentImpressions(state.recentImpressions, now);
  const el = document.createElement('div');
  el.className = 'floating-menu impression-menu';
  el.setAttribute('role', 'menu');
  el.setAttribute('aria-label', 'Recent pages');
  if (!entries.length) {
    el.innerHTML = '<div class="impression-empty">No page to anchor to</div>';
  } else {
    el.innerHTML = entries.map((entry, i) => `
      <button type="button" class="impression-row" data-impression="${i}" role="menuitem">
        <span class="impression-label">${esc(impressionLabel(entry, impressionMeta(entry)))}</span>
        <span class="impression-time">${esc(relativeTimeLabel(entry.at, now))}</span>
      </button>`).join('');
  }
  el.addEventListener('click', (e) => {
    const row = e.target.closest('[data-impression]');
    if (!row) return;
    const entry = entries[Number(row.dataset.impression)];
    if (!entry) return;
    closeFloatingMenu();
    insertMdQuickAction(ta, 'anchor', { anchor: formatPageAnchor(entry) });
  });
  showFloatingMenu(anchorBtn, el);
}

function renderNotebookBody() {
  closeNbComplete(); // a re-render rebuilds the cells: drop any popup
  const body = $('#notebook-body', view);
  if (!body) return;
  body.classList.remove('has-quick-actions'); // re-added below for md notes
  if (state.activeTabKind === 'note' && !state.activeNoteName) {
    // No editable note is open (notes.md opens here only via Manage →
    // Edit): one line pointing at the Files panel — the way back in.
    body.innerHTML = `<div class="notebook-empty">No note open — open Files to pick one.</div>`;
    return;
  }
  if (state.activeNoteKind === 'ipynb') {
    renderIpynbBody(body);
    return;
  }
  // Markdown notes are always edited here; the rendered preview lives in
  // the LEFT pane's Preview tab (pick the note there). One slim row of
  // quick actions sits above the editor — labels only, no prose.
  body.classList.add('has-quick-actions');
  // The Page anchor action is a split button: the main button inserts an
  // anchor for the current page; the chevron opens a dropdown of recent
  // pages. (Screenshot moved to the reader top bar — it is global now.)
  const splitBtn = (a, menuTitle, menuLabel) => `<span class="md-action-split"><button type="button" data-md-action="${a.id}" title="${esc(a.title)}">${esc(a.label)}</button><button type="button" class="md-action-chevron" data-md-action-menu="${a.id}" title="${esc(menuTitle)}" aria-label="${esc(menuLabel)}">▾</button></span>`;
  const actionsHtml = MD_QUICK_ACTIONS.map((a) => {
    if (a.id === 'anchor') return splitBtn(a, 'Anchor to a page you looked at recently', 'Recent pages');
    return `<button type="button" data-md-action="${a.id}" title="${esc(a.title)}">${esc(a.label)}</button>`;
  }).join('');
  body.innerHTML = `<div class="md-quick-actions" role="toolbar" aria-label="Quick actions">${actionsHtml}</div><div class="md-anchor-control" id="md-anchor-control"></div><textarea class="md-editor" id="md-editor" spellcheck="false"></textarea>`;
  const ta = $('#md-editor', body);
  // mousedown preventDefault keeps focus (and the selection) in the
  // editor while a quick-action button is clicked.
  $('.md-quick-actions', body).addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) e.preventDefault();
  });
  $('.md-quick-actions', body).addEventListener('click', (e) => {
    const menuBtn = e.target.closest('button[data-md-action-menu]');
    if (menuBtn) {
      openAnchorImpressionsMenu(menuBtn, ta); return;
    }
    const btn = e.target.closest('button[data-md-action]');
    if (!btn) return;
    insertMdQuickAction(ta, btn.dataset.mdAction);
  });
  ta.value = state.activeNoteContent;
  ta.addEventListener('focus', () => { state.editorFocused = true; });
  ta.addEventListener('blur', () => {
    state.editorFocused = false;
    // Autosave on blur (debounced): only PUT when the text changed.
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => saveActiveMdNote(false), 400);
  });
  ta.addEventListener('input', () => {
    state.activeNoteContent = ta.value;
    setSaveStatus('Unsaved changes', 'dirty');
    // Autosave (debounced): the Save button is gone — typing saves itself.
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => saveActiveMdNote(false), 800);
    // The left Preview tab shows the same note when it is the previewed
    // one — keep it live.
    if (previewNoteName() === state.activeNoteName) {
      if (state.activeNoteName === 'notes.md') syncNotesMdCache(ta.value);
      if (leftPreviewTimer) clearTimeout(leftPreviewTimer);
      leftPreviewTimer = setTimeout(() => renderLeftPreview(), 400);
    }
  });
  // Pasting a screenshot uploads it first, then offers Append / Copy in a
  // popup — nothing is inserted until he picks one. Text pastes are
  // untouched (no image item on the clipboard).
  ta.addEventListener('paste', (e) => handleMdEditorPaste(ta, e));
  // The anchor control lists the notes.md entries pointing at this note.
  const anchorHost = $('#md-anchor-control', body);
  if (anchorHost) anchorHost.addEventListener('click', onAnchorControlClick);
  renderAnchorControl();
}

/* Typeset LaTeX math in a rendered markdown element (notebook markdown
   cells AND the left Markdown preview both go through renderMdPreview,
   so one call covers both). KaTeX is vendored locally (public/vendor/
   katex — katex.min.js + auto-render.min.js + CSS + fonts, no CDN);
   renderMathInElement is its auto-render helper. Delimiters: inline
   $...$ and \(...\), display $$...$$ and \[...\], plus
   \begin{equation}/\begin{align} environments (the UDL labs use them).
   throwOnError: false — a construct KaTeX cannot render falls back to
   the raw source text (shown red, but visible) instead of breaking the
   cell. Code/pre are skipped by auto-render's ignoredTags. No-op when
   KaTeX failed to load. */
const KATEX_DELIMITERS = [
  { left: '$$', right: '$$', display: true },
  { left: '$', right: '$', display: false },
  { left: '\\(', right: '\\)', display: false },
  { left: '\\[', right: '\\]', display: true },
  { left: '\\begin{equation}', right: '\\end{equation}', display: true },
  { left: '\\begin{equation*}', right: '\\end{equation*}', display: true },
  { left: '\\begin{align}', right: '\\end{align}', display: true },
  { left: '\\begin{align*}', right: '\\end{align*}', display: true },
];

function renderMathInPreview(el) {
  if (!el || typeof window.renderMathInElement !== 'function') return;
  try {
    window.renderMathInElement(el, {
      delimiters: KATEX_DELIMITERS,
      throwOnError: false,
      strict: 'ignore',
    });
  } catch {
    // Math is decorative here — a failure must never break the preview.
  }
}

/* Render markdown into el; tag headings with data-h for scroll-spy and
   attach a Run button to python/java/javascript fenced code blocks. */
function renderMdPreview(el, text) {
  el.innerHTML = window.marked ? window.marked.parse(text || '') : esc(text || '');
  rewriteAssetSrcs(el); // exported plots (assets/...) resolve via the asset API
  renderMathInPreview(el); // $...$ / $$...$$ / \begin{equation} → typeset KaTeX
  $$('h2, h3', el).forEach((h) => { h.dataset.h = normalizeHeading(h.textContent); });
  // Page anchors: an `<!-- @page N · source: <id> -->` comment in the
  // markdown becomes a chip; clicking it jumps the LEFT pane to that
  // page/slide in the correct source tab. (marked keeps HTML comments as
  // Comment nodes, so they are findable after the render.)
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_COMMENT);
  const comments = [];
  while (walker.nextNode()) comments.push(walker.currentNode);
  comments.forEach((comment) => {
    const m = comment.textContent.match(/^\s*@page\s+(\d+)\s*·\s*source:\s*([^\s>]+)(?:\s*·\s*note:\s*([^\s>]+))?\s*$/);
    if (!m) return;
    const anchor = { page: Number(m[1]), sourceId: m[2], note: m[3] ?? null };
    const material = anchor.sourceId === PAGE_ANCHOR_SOURCE_BOOK
      ? null
      : (state.materials || []).find((x) => x.id === anchor.sourceId) || null;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'page-anchor-chip';
    chip.dataset.anchorSource = anchor.sourceId;
    chip.dataset.anchorPage = String(anchor.page);
    chip.textContent = anchorChipLabel(anchor, material);
    const jumpWord = anchor.sourceId === PAGE_ANCHOR_SOURCE_BOOK
      ? `p. ${anchor.page} of the book`
      : material?.kind === 'slides'
        ? `slide ${anchor.page} of ${material.label || anchor.sourceId}`
        : `p. ${anchor.page} of ${material?.label || anchor.sourceId}`;
    if (anchor.note) {
      // A linked anchor opens its note file (master note anchor → note);
      // the page is still shown on the chip. When the note file is gone
      // (renamed or deleted outside the cascade), fall back to the page
      // jump so the anchor still does something.
      chip.classList.add('note-link-chip');
      chip.dataset.noteLink = anchor.note;
      chip.title = `Open ${anchor.note} (anchored at ${jumpWord})`;
      chip.addEventListener('click', () => {
        if ((state.notes || []).some((n) => n.name === anchor.note)) {
          openNoteFromDirectory(anchor.note);
        } else {
          setSaveStatus(`${anchor.note} is gone — jumping to ${jumpWord} instead.`, 'error');
          jumpToAnchor(anchor.sourceId, anchor.page);
        }
      });
    } else {
      chip.title = `Jump to ${jumpWord}`;
      chip.addEventListener('click', () => jumpToAnchor(anchor.sourceId, anchor.page));
    }
    comment.replaceWith(chip);
  });
  $$('pre', el).forEach((pre) => {
    const code = $('code', pre);
    if (!code) return;
    // Syntax-highlight the block (same vendored highlight.js as the code
    // cells; any language hljs knows, not just the runnable three).
    // highlightElement only rewrites innerHTML — textContent is
    // untouched, so the Run button below still reads the raw source.
    if (window.hljs) {
      const hlLang = (code.className.match(/language-([\w-]+)/) || [])[1];
      if (hlLang && window.hljs.getLanguage(hlLang.toLowerCase())) {
        try { window.hljs.highlightElement(code); } catch { /* leave plain */ }
      }
    }
    const lang = (code.className.match(/language-([\w-]+)/) || [])[1];
    if (!lang || !RUNNABLE_LANGS.includes(lang.toLowerCase())) return;
    const bar = document.createElement('div');
    bar.className = 'code-run-bar';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'run-btn';
    btn.textContent = '▶ Run';
    const out = document.createElement('div');
    out.className = 'run-output';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Running…';
      out.innerHTML = '';
      try {
        const result = await runCode(lang.toLowerCase(), code.textContent);
        out.innerHTML = renderExecuteResult(result);
      } catch (err) {
        out.innerHTML = `<span class="run-stderr">${esc(err.message)}</span>`;
      }
      btn.disabled = false;
      btn.textContent = '▶ Run';
    });
    bar.appendChild(btn);
    pre.after(bar);
    bar.after(out);
  });
}

/* The notebook context ({slug, path}) lets a Python run stage the
   repo files of a GitHub-imported notebook; omitted for markdown code
   blocks and for notebooks without one. */
function notebookExecuteContext() {
  if (state.activeNoteKind !== 'ipynb') return null;
  return { slug: state.project.slug, path: notebookPath() };
}

async function runCode(language, code, notebook, options = {}) {
  const body = { language, code };
  if (notebook) body.notebook = notebook;
  if (options.restart) body.restart = true;
  return apiJson('/api/execute', 'POST', body);
}

/* Run cells 0..N in one shared session; returns {results: [...]} aligned
   with the submitted cells. A cell that raises stops the run; later
   results carry skipped: true. {restart: true} (Run all above) restarts
   the Python session first, then runs the cells in the fresh session. */
async function runCells(language, sources, notebook, options = {}) {
  const body = { language, cells: sources.map((source) => ({ source })) };
  if (notebook) body.notebook = notebook;
  if (options.restart) body.restart = true;
  return apiJson('/api/execute', 'POST', body);
}

/* Render {stdout, stderr, exitCode, images} into HTML. A run that found
   its Python session restarted (timeout, crash, idle expiry) says so
   up front — the earlier variables are gone. */
function renderExecuteResult(result) {
  let html = '';
  if (result.sessionRestarted) {
    html += '<span class="run-stderr">Session restarted — variables from earlier cells were lost.</span>';
  }
  if (result.stdout) html += esc(result.stdout);
  if (result.stderr) html += `<span class="run-stderr">${esc(result.stderr)}</span>`;
  if (result.exitCode != null && result.exitCode !== 0 && !result.stderr) {
    html += `<span class="run-stderr">Exit code ${result.exitCode}</span>`;
  }
  if (Array.isArray(result.images)) {
    result.images.forEach((img) => {
      if (img && img.data) {
        html += `<img src="data:${esc(img.mime || 'image/png')};base64,${img.data}" alt="output image">`;
      }
    });
  }
  return html || '<span style="color:#8a7a68">(no output)</span>';
}

async function saveActiveMdNote(showStatus) {
  if (state.activeNoteKind !== 'md' || !state.activeNoteName) return;
  const name = state.activeNoteName;
  const content = state.activeNoteContent;
  if (showStatus) setSaveStatus('Saving…');
  try {
    await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(name)}`,
      'PUT', { content });
    state.headings = headingsFromMarkdown(content);
    renderChapterPanel();
    if (name === 'notes.md') syncNotesMdCache(content);
    // Only the note being previewed refreshes the left Preview tab.
    if (previewNoteName() === name) renderLeftPreview();
    if (showStatus) {
      const t = new Date();
      setSaveStatus(`Saved ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`);
    } else {
      setSaveStatus('Saved');
    }
  } catch (err) {
    setSaveStatus(`Save failed: ${err.message}`, 'error');
  }
}

async function saveNotebook() {
  // Blur can fire after navigation (e.g. reader -> Admin) already nulled
  // the reader state via resetReaderState(); there is nothing to save then.
  if (!state.project || !state.activeNotebook) return;
  const text = JSON.stringify(state.activeNotebook, null, 2);
  state.activeNoteContent = text;
  const slug = encodeURIComponent(state.project.slug);
  try {
    if (state.activeTabKind === 'lab' && state.activeLab) {
      // Lab tabs save through the labs API, not the notes API.
      await apiJson(`/api/projects/${slug}/labs/${encodeURIComponent(state.activeLab.chapter)}/${encodeURIComponent(state.activeLab.name)}`,
        'PUT', { content: text });
    } else if (state.activeTabKind === 'section' && state.activeSection) {
      // Section tabs save through the sections API.
      await apiJson(`/api/projects/${slug}/sections/${encodeURIComponent(state.activeSection.sectionId)}/notebooks/${encodeURIComponent(state.activeSection.name)}`,
        'PUT', { content: text });
    } else {
      await apiJson(`/api/projects/${slug}/notes/${encodeURIComponent(state.activeNoteName)}`,
        'PUT', { content: text });
    }
    state.headings = headingsFromNotebook(state.activeNotebook);
    renderChapterPanel();
    setSaveStatus('Saved');
  } catch (err) {
    setSaveStatus(`Save failed: ${err.message}`, 'error');
  }
}

/* ---------------- creating notebooks ---------------- */

// One-click export of the master: the master IS a single file, so export
// downloads the saved notes.md as `<slug>-notes.md`. (The editor may hold
// unsaved typing — the export is the saved file, like a download.)
/* Create a markdown note from the + menu: prompt for the name with a
   prefilled first-free name; if the name already exists, open it instead
   of overwriting. */
async function createMdNote() {
  const name = window.prompt('New markdown note name (ends with .md):',
    firstFreeName(state.notes.map((n) => n.name), 'note', '.md'));
  if (!name) return;
  const clean = name.trim().endsWith('.md') ? name.trim() : `${name.trim()}.md`;
  if (state.notes.some((n) => n.name === clean)) {
    state.openNotes.add(clean);
    persistWorkTabs();
    await loadNote(clean);
    renderNotebookPane();
    renderChapterPanel();
    return;
  }
  try {
    await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(clean)}`,
      'PUT', { content: `# ${clean.replace(/\.md$/, '')}\n` });
    state.notes.push({ name: clean, kind: 'md' });
    state.openNotes.add(clean);
    persistWorkTabs();
    await loadNote(clean);
    renderNotebookPane();
    renderChapterPanel();
  } catch (err) {
    window.alert(`Could not create the note: ${err.message}`);
  }
}

/* Create a notebook of one language from the + menu. Language is stored
   per notebook in metadata (kernelspec + language_info), so each kind is
   one click — no language prompt. A name that already exists opens the
   existing notebook instead of overwriting it. */
async function createIpynbNote(lang = 'python') {
  lang = RUNNABLE_LANGS.includes(lang) ? lang : 'python';
  // Language-aware prompt; .ipynb is appended automatically below if
  // the typed name lacks it, so the dialog never presents it as a
  // requirement. The prefill is still the full default filename.
  const name = window.prompt(`New ${LANG_DISPLAY[lang]} notebook name:`,
    firstFreeName(state.notes.map((n) => n.name), `${lang}-scratch`, '.ipynb'));
  if (!name) return;
  const clean = name.trim().endsWith('.ipynb') ? name.trim() : `${name.trim()}.ipynb`;
  if (state.notes.some((n) => n.name === clean)) {
    state.openNotes.add(clean);
    persistWorkTabs();
    await loadNote(clean);
    renderNotebookPane();
    renderChapterPanel();
    return;
  }
  // New notebooks start Jupyter-style: one empty code cell, no
  // auto-created markdown title cell (user 2026-11-12).
  const nb = {
    cells: [{ cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: [] }],
    metadata: { kernelspec: { display_name: lang, language: lang, name: lang }, language_info: { name: lang } },
    nbformat: 4,
    nbformat_minor: 5,
  };
  try {
    await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/notes/${encodeURIComponent(clean)}`,
      'PUT', { content: JSON.stringify(nb, null, 2) });
    state.notes.push({ name: clean, kind: 'ipynb' });
    state.openNotes.add(clean);
    persistWorkTabs();
    await loadNote(clean);
    renderNotebookPane();
    renderChapterPanel();
  } catch (err) {
    window.alert(`Could not create the notebook: ${err.message}`);
  }
}

/* ---------------- ipynb rendering ---------------- */

function nbCellSource(cell) {
  return Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '');
}

function setNbCellSource(cell, text) {
  // Keep nbformat shape: store source as a single string (accepted by the
  // backend's documented shape, string or string[]).
  cell.source = text;
}

/* Notebook cell editors auto-grow to fit their content: height follows
   the code (minimum ~3 lines from CSS min-height), so a normal cell
   never shows a cramped inner scroll. NB_CELL_MAX_HEIGHT is the AUTO-fit
   cap — past it the editor scrolls internally instead of taking over
   the page. A manual drag (the explicit .nb-cell-resize bar under the
   editor) sets a MINIMUM height for the session, kept in cellManualHeights
   (WeakMap keyed by cell object: never written into the .ipynb, dies with
   the cell, so a reload / tab switch starts fresh). Auto-grow still
   grows past a dragged height when the content is taller, but never
   shrinks below it; the 480px cap does not apply once a cell has been
   dragged. No-op while the editor is hidden (scrollHeight is 0 then);
   fitCellEditors re-fits when the pane becomes visible. */
const NB_CELL_MAX_HEIGHT = 480;
const cellManualHeights = new WeakMap();

/* The notebook cell an editor textarea belongs to (set as data-cell-idx
   at render time), for its dragged minimum height. */
function cellForEditor(ta) {
  const idx = Number(ta?.dataset?.cellIdx);
  if (!Number.isInteger(idx)) return null;
  return state.activeNotebook?.cells?.[idx] ?? null;
}

function manualMinHeightFor(ta) {
  const cell = cellForEditor(ta);
  return cell ? (cellManualHeights.get(cell) || 0) : 0;
}

/* Syntax highlighting for code cells + markdown code blocks (highlight.js,
   vendored in public/vendor/highlight — no CDN, no build step). The code
   cell keeps its textarea as the editor: a highlighted <pre> sits behind
   it (transparent text), so editing behaviour is unchanged. highlight.js
   is a progressive enhancement — if the vendor script failed to load,
   everything renders plain exactly as before. */
function highlightCodeHtml(source, lang) {
  if (!window.hljs || !source) return null;
  const l = String(lang || '').toLowerCase();
  if (!l || !window.hljs.getLanguage(l)) return null;
  try { return window.hljs.highlight(source, { language: l }).value; }
  catch { return null; } // unknown grammar / bad input: fall back to plain
}

/* Repaint the highlight overlay for a code-cell textarea, and keep it
   aligned: same scroll position as the textarea, and the same wrap width
   (a vertical scrollbar shrinks the textarea's content box — pad the
   <pre> by the scrollbar width so long lines wrap at the same place).
   A trailing newline gets one extra so the <pre> keeps the textarea's
   final empty line. */
function syncCodeHighlight(ta) {
  const wrap = ta?.closest('.nb-code-wrap');
  if (!wrap) return;
  const pre = $('.nb-code-hl', wrap);
  const code = pre && $('code', pre);
  if (!pre || !code) return;
  // A live ghost is painted right after the caret: the highlighted text
  // before the caret, the dimmed ghost span, then the highlighted text
  // after it. The two halves are highlighted separately — no attempt is
  // made to map a character offset into already-highlighted HTML.
  const ghost = nbGhostFor(ta);
  if (ghost !== null) {
    const offset = nbGhostState.offset;
    const lang = notebookLanguage();
    const before = highlightCodeHtml(ta.value.slice(0, offset), lang);
    const after = highlightCodeHtml(ta.value.slice(offset), lang);
    code.innerHTML = (before === null ? esc(ta.value.slice(0, offset)) : before)
      + `<span class="nb-ghost">${esc(ghost)}</span>`
      + (after === null ? esc(ta.value.slice(offset)) : after);
  } else {
    const html = highlightCodeHtml(ta.value, notebookLanguage());
    code.innerHTML = html === null ? esc(ta.value) : html;
  }
  if (ta.value.endsWith('\n')) code.innerHTML += '\n';
  pre.scrollTop = ta.scrollTop;
  pre.scrollLeft = ta.scrollLeft;
  // offsetWidth - clientWidth is the vertical scrollbar width (0 while
  // auto-grow keeps the editor short of the 480px cap).
  pre.style.paddingRight = `${14 + (ta.offsetWidth - ta.clientWidth)}px`;
}

function autoGrowCellEditor(ta) {
  if (!ta || !ta.isConnected || ta.offsetParent === null) return;
  ta.style.height = 'auto';
  const content = ta.scrollHeight;
  const manual = manualMinHeightFor(ta);
  let h;
  if (manual > 0) {
    // Dragged height is a floor for the session: grow past it when the
    // content is taller, never shrink below it.
    h = Math.max(content, manual);
    ta.style.overflowY = 'hidden';
  } else {
    h = Math.min(content, NB_CELL_MAX_HEIGHT);
    ta.style.overflowY = content > NB_CELL_MAX_HEIGHT ? 'auto' : 'hidden';
  }
  ta.style.height = `${h}px`;
}

/* Explicit drag handle under a cell editor (the native textarea grip is
   a ~12px texture that is effectively invisible against the dark code
   background, so the user drags this bar instead). Pointer drag resizes
   live; the height is recorded as the cell's manual minimum, so the
   next keystroke (auto-grow) keeps it. Dragging shorter than the
   content has no lasting effect — the drag is a floor, and auto-grow
   re-expands to fit the content on release. */
function attachCellResize(handle, ta, cell) {
  if (!handle || !ta) return;
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = ta.offsetHeight;
    try { handle.setPointerCapture(e.pointerId); } catch { /* no capture */ }
    const onMove = (ev) => {
      const h = Math.max(88, startH + (ev.clientY - startY));
      ta.style.height = `${h}px`;
      ta.style.overflowY = ta.scrollHeight > h ? 'auto' : 'hidden';
      if (cell) cellManualHeights.set(cell, h);
    };
    const done = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', done);
      handle.removeEventListener('pointercancel', done);
      autoGrowCellEditor(ta); // reconcile: keeps the dragged minimum, grows if content is taller
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', done);
    handle.addEventListener('pointercancel', done);
  });
}

/* Re-fit every cell editor currently on screen (code cells + any
   markdown cell editor open in Edit mode). */
function fitCellEditors() {
  $$('#nb-cells textarea.nb-code-source, #nb-cells [data-md-editor]:not([hidden]) textarea')
    .forEach(autoGrowCellEditor);
}

/* Code cells from the top through notebook index idx, in order. */
function codeCellsUpTo(idx) {
  const list = [];
  (state.activeNotebook?.cells ?? []).forEach((c, i) => {
    if (c.cell_type === 'code' && i <= idx) list.push({ nbIndex: i, cell: c });
  });
  return list;
}

/* Cell Stop button (Python notebooks only — JS/Java runs are
   one-shot, no session to interrupt). While a cell executes, ■ Stop
   replaces its ▶ Run button in the same spot (a Run all sequence
   moves it from cell to cell); idle cells show ▶ Run. First click
   interrupts (SIGINT → KeyboardInterrupt, session + variables
   survive) and stops the sequence at that cell; if the run is still
   going 3s later the same button becomes ■ Force stop (kill +
   restart the session, variables lost) for code that ignores
   SIGINT. Runs serialize server-side per session, so the executing
   cell is the head of nbRunQueue. The run's notebook context is
   captured at run start, so Stop always targets the session that is
   actually running. */
let nbRunQueue = []; // cell indexes, head = executing now
let nbRunContext = null;
let nbRunBusyCount = 0; // run sequences + single-cell runs in flight
let nbStopForceArmed = false;
let nbStopForceSent = false;
let nbStopArmTimer = null;

/* Per-cell run visualization. A Python run sequence (Run all / Run all
   above) records its cells here: the executing cell's card is
   highlighted with a Running… label in its head row, finished cells
   carry ✓, cells still to come are dimmed with a Queued label. The
   pane never auto-scrolls (his call): a toolbar jump button
   (↓ Cell N) appears while a run is in progress and scrolls to the
   executing cell only when clicked. A single-cell Run
   gets the highlight + label only (no ✓/Queued, no scrolling — he
   just clicked it). State lives only for the run: it is keyed to the
   notebook it started in, so switching notebooks shows no markers
   there, and the sequence end (finish, error, interrupt) clears
   everything. JS/Java runs are one-shot with no per-cell sequence,
   so they get no markers, like Stop. */
let nbRunProgress = null; // {key, cells, done, current, position, total, statusEls, mirroredToolbar}
let nbRunVisualKey = null; // notebook the queue head belongs to

/* Scroll the notebook pane (never the page) so cell idx sits near
   the top. Only ever called from the jump button — runs never move
   the view on their own. */
function scrollNbCellIntoView(idx) {
  const body = $('#notebook-body', view);
  const cellEl = $(`#nb-cells .nb-cell[data-nb-index="${idx}"]`);
  if (!body || !cellEl) return false;
  // The sticky toolbar row overlays the pane top; land the cell
  // below it, not underneath.
  const row = $('.nb-runall-row', body);
  const offset = (row ? row.getBoundingClientRect().height : 0) + 12;
  const top = Math.max(0,
    body.scrollTop + cellEl.getBoundingClientRect().top
    - body.getBoundingClientRect().top - offset);
  body.scrollTo({ top, behavior: 'smooth' });
  return true;
}

/* The toolbar jump button: scroll to the executing cell (the run
   queue's head — a sequence's current cell or a single-cell run). */
function jumpToRunningNbCell() {
  if (!nbRunQueue.length || nbRunVisualKey !== notebookKey()) return;
  scrollNbCellIntoView(nbRunQueue[0]);
}

function syncNbRunVisual() {
  const key = notebookKey();
  const runningIdx = (nbRunQueue.length && nbRunVisualKey === key) ? nbRunQueue[0] : null;
  const progress = (nbRunProgress && nbRunProgress.key === key) ? nbRunProgress : null;
  $$('#nb-cells .nb-cell').forEach((cellEl) => {
    const idx = Number(cellEl.dataset.nbIndex);
    const isRunning = idx === runningIdx;
    const isDone = !!progress && progress.done.has(idx);
    const isQueued = !!progress && !isDone && !isRunning && progress.cells.includes(idx);
    cellEl.classList.toggle('nb-cell-running', isRunning);
    cellEl.classList.toggle('nb-cell-done', isDone);
    cellEl.classList.toggle('nb-cell-queued', isQueued);
    const marker = $('[data-cell-run-state]', cellEl);
    if (marker) {
      marker.textContent = isRunning ? 'Running…' : isDone ? '✓' : isQueued ? 'Queued' : '';
    }
  });
  // Jump button: visible only while a cell executes in this
  // notebook, labelled with its number as the sequence advances.
  const jumpBtn = $('#nb-jump-running', view);
  if (jumpBtn) {
    jumpBtn.hidden = runningIdx == null;
    jumpBtn.disabled = runningIdx == null;
    if (runningIdx != null) jumpBtn.textContent = `↓ Cell ${runningIdx + 1}`;
  }
  // Progress text on the run status (the toolbar's, plus the cell
  // status Run all above reports into). A re-render mid-run replaces
  // the toolbar element, so re-collect it.
  if (progress && progress.current != null) {
    const toolbar = $('#nb-runall-status', view);
    if (toolbar && !progress.statusEls.includes(toolbar)) {
      progress.statusEls.push(toolbar);
      if (!progress.mirroredToolbar) progress.mirroredToolbar = toolbar;
    }
    const text = `Running cell ${progress.current + 1} (${progress.position}/${progress.total})`;
    progress.statusEls.forEach((el) => {
      if (el.isConnected) el.textContent = text;
    });
  }
}

function syncNbStopButtons() {
  const runningIdx = nbRunQueue.length ? nbRunQueue[0] : null;
  // Stop/jump belong to the notebook the run started in; switching
  // notebooks mid-run shows neither there.
  const inRunNotebook = runningIdx != null && nbRunVisualKey === notebookKey();
  $$('#nb-cells [data-cell-stop]').forEach((btn) => {
    const idx = Number(btn.dataset.cellStop);
    const active = inRunNotebook && idx === runningIdx;
    btn.hidden = !active;
    // Stop takes the Run button's place while the cell executes.
    const runBtn = $(`#nb-cells [data-cell-run="${idx}"]`);
    if (runBtn) runBtn.hidden = active;
    if (!active) return;
    btn.textContent = nbStopForceArmed ? '■ Force stop' : '■ Stop';
    btn.title = nbStopForceArmed
      ? 'Kill and restart the session (variables will be lost)'
      : 'Stop this cell (session and variables survive)';
    btn.disabled = nbStopForceSent;
  });
  // Toolbar Stop mirrors the executing cell's Stop exactly — same
  // state machine (nbStopForceArmed/Sent, shared escalation timer in
  // stopNbRun), so whichever he clicks, both reflect it. It lives in
  // the sticky toolbar row, reachable when the executing cell is
  // off-screen; visible under the same rule as the jump button.
  const toolbarStop = $('#nb-stop-running', view);
  if (toolbarStop) {
    toolbarStop.hidden = !inRunNotebook;
    if (inRunNotebook) {
      toolbarStop.textContent = nbStopForceArmed ? '■ Force stop' : '■ Stop';
      toolbarStop.title = nbStopForceArmed
        ? 'Kill and restart the session (variables will be lost)'
        : 'Stop the running cell (session and variables survive)';
      toolbarStop.disabled = nbStopForceSent;
    }
  }
  // No run button is clickable while any run is in flight: a sequence
  // disables them all (not just the ones present at its start — a
  // mid-run re-render must not resurrect enabled ones), and a
  // single-cell run disables the other cells' Run / Run all above so
  // nothing queues behind it server-side.
  const busy = nbRunBusyCount > 0 || nbRunQueue.length > 0;
  $$('#nb-cells .run-btn, #nb-run-all').forEach((b) => { b.disabled = busy; });
  const undoBtn = $('#nb-undo', view);
  if (undoBtn) {
    if (busy) undoBtn.disabled = true;
    else syncNbUndoButton(); // back to following its stack
  }
  syncNbRunVisual();
}

function beginNbRun(context, cellIdx) {
  if (nbRunQueue.length === 0) {
    nbRunContext = context;
    nbRunVisualKey = notebookKey();
  }
  nbRunQueue.push(cellIdx);
  syncNbStopButtons();
}

function endNbRun() {
  nbRunQueue.shift();
  // Force-stop escalation belongs to the cell that just finished;
  // the next cell starts again from a plain Stop.
  nbStopForceArmed = false;
  nbStopForceSent = false;
  if (nbStopArmTimer) clearTimeout(nbStopArmTimer);
  nbStopArmTimer = null;
  if (nbRunQueue.length === 0) {
    nbRunContext = null;
    nbRunVisualKey = null;
  }
  syncNbStopButtons();
}

async function stopNbRun() {
  if (!nbRunContext || nbRunQueue.length === 0) return;
  const force = nbStopForceArmed;
  if (force) {
    nbStopForceSent = true;
    syncNbStopButtons();
  } else {
    // Still running 3s after the interrupt: offer the force stop.
    if (nbStopArmTimer) clearTimeout(nbStopArmTimer);
    nbStopArmTimer = setTimeout(() => {
      nbStopArmTimer = null;
      if (nbRunQueue.length > 0) {
        nbStopForceArmed = true;
        syncNbStopButtons();
      }
    }, 3000);
  }
  try {
    await apiJson('/api/execute/interrupt', 'POST', { notebook: nbRunContext, force });
  } catch { /* the run's own result reports what happened */ }
}

/* Run a list of code cells [{nbIndex, cell}] in one shared session and
   apply the per-cell results in place. Skipped cells (after an error
   or a Stop interrupt) keep their previous outputs. Saves the
   notebook once at the end. All run buttons are disabled while a
   run-all is in flight so a concurrent single-cell run cannot race
   the save. Python runs one request per cell (the executing cell's
   ■ Stop replaces its ▶ Run; outputs land progressively); JavaScript
   keeps the one-shot cells mode. With {restart: true} (Run all
   above) the Python session is restarted first. */
async function runNotebookCells(list, statusEl, options = {}) {
  if (!list.length) return;
  const lang = state.activeNotebook?.metadata?.language_info?.name
    || state.activeNotebook?.metadata?.kernelspec?.language || 'python';
  nbRunBusyCount += 1;
  syncNbStopButtons(); // every run button disabled for the sequence
  if (statusEl) statusEl.textContent = 'Running…';
  try {
    let ran = 0;
    let failed = null;
    let sessionRestarted = false;
    const applyResult = ({ nbIndex, cell }, r) => {
      ran += 1;
      if (r.sessionRestarted) sessionRestarted = true;
      cell.outputs = outputsFromExecuteResult(r);
      cell.execution_count = ++state.execCounter;
      renderCellOutputs($(`[data-cell-output="${nbIndex}"]`, $('#nb-cells')), cell);
      if (r.exitCode !== 0 && r.exitCode != null && failed == null) failed = nbIndex;
    };
    if (lang === 'python') {
      // One request per cell, in order: the client knows which cell
      // is executing (its ■ Stop replaces ▶ Run), outputs land
      // progressively, and an interrupt/error stops the sequence at
      // that cell. {restart: true} rides the first cell only. The
      // progress state drives the per-cell markers/highlight; the
      // toolbar status mirrors the cell status Run all above reports
      // into, so progress is visible from the top of the pane either
      // way. The view never moves on its own — the toolbar jump
      // button (↓ Cell N) is the only scroll.
      const context = notebookExecuteContext();
      const toolbarStatus = $('#nb-runall-status', view);
      nbRunProgress = {
        key: notebookKey(),
        cells: list.map(({ nbIndex }) => nbIndex),
        done: new Set(),
        current: null,
        position: 0,
        total: list.length,
        statusEls: [...new Set([statusEl, toolbarStatus].filter(Boolean))],
        mirroredToolbar: toolbarStatus && toolbarStatus !== statusEl ? toolbarStatus : null,
      };
      syncNbRunVisual();
      try {
        for (let k = 0; k < list.length; k++) {
          const { nbIndex, cell } = list[k];
          nbRunProgress.current = nbIndex;
          nbRunProgress.position = k + 1;
          syncNbRunVisual();
          beginNbRun(context, nbIndex);
          let r;
          try {
            r = await runCode(lang, nbCellSource(cell), context,
              { restart: options.restart === true && k === 0 });
          } finally {
            endNbRun();
          }
          applyResult(list[k], r);
          nbRunProgress.done.add(nbIndex);
          nbRunProgress.current = null;
          syncNbRunVisual();
          if (failed != null) break; // later cells keep previous outputs
        }
      } finally {
        // Sequence over (finish, error or interrupt): markers and
        // highlight clear; the summary text below owns the status.
        const mirrored = nbRunProgress.mirroredToolbar;
        if (mirrored && mirrored.textContent.startsWith('Running cell ')) {
          mirrored.textContent = '';
        }
        nbRunProgress = null;
        syncNbRunVisual();
      }
    } else {
      // JavaScript: one one-shot request, cells share one scope.
      const { results } = await runCells(lang, list.map(({ cell }) => nbCellSource(cell)), notebookExecuteContext(), options);
      list.forEach((item, k) => {
        const r = results[k];
        if (r && !r.skipped) applyResult(item, r);
      });
    }
    await saveNotebook();
    if (statusEl) {
      // Only Python has a session to restart — JavaScript runs are
      // one-shot, so Run all above there must not claim a restart.
      const prefix = (options.restart && lang === 'python')
        ? 'Restarted session, '
        : (sessionRestarted ? 'Session restarted (variables lost), ' : '');
      statusEl.textContent = failed != null
        ? `${prefix}Stopped at cell ${failed + 1} (error)`
        : `${prefix}Ran ${ran} cell${ran === 1 ? '' : 's'}`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Run failed: ${err.message}`;
  } finally {
    nbRunBusyCount -= 1;
    syncNbStopButtons();
    syncNbUndoButton(); // Undo's disabled state follows its stack, not the run
  }
}

// Add-cell scroll preservation: renderIpynbBody rebuilds #notebook-body
// via innerHTML, and the rebuild re-lays out every cell at fresh heights,
// so the preserved scrollTop lands on different content — the view drifts
// down a little on every add (measured: +38px at scrollTop 600, +76px at
// 1200, worse the further down the notebook is scrolled). Delete has the
// same drift. The add/delete handlers capture the scrollTop at click time;
// the render restores it after fitCellEditors() settles the cell heights,
// so the view stays where it was. The flag is only set by add/delete, so
// tab switches and other re-renders still start at the top as before.
let pendingNbScrollTop = null;
function captureNbScrollTop() {
  const body = $('#notebook-body', view);
  pendingNbScrollTop = body ? body.scrollTop : null;
}

/* ---------------- per-notebook last-viewed cell ---------------- */
// Which cell he was on, per notebook (see public/notebookPosition.js):
// one localStorage entry per project, keyed by notebookKey(). The
// notebook files are never touched — viewing position is browser-local,
// exactly like the reading position. Restore happens ONLY on notebook
// open (the loaders set pendingNbPositionKey); re-renders from add /
// delete / AI Apply never set it, so they never jump the view — the
// pendingNbScrollTop scroll fix owns those.
// Save triggers: a debounced scroll on #notebook-body, and a synchronous
// save when leaving the notebook (loader start, project switch,
// beforeunload) so a switch that never scrolled still records it.
// A fresh open at the top is never recorded: the save skips a notebook
// whose position this session has not established and that sits on its
// first cell — otherwise opening a notebook would overwrite its stored
// cell with the untouched top before the restore runs.
let pendingNbPositionKey = null;
let nbPositionSaveTimer = null;
let nbPositionSaveKey = null;
let nbPositionScrollWatch = false;

function notebookPositionStorageKey() {
  return `nm-notebook-position:${state.project?.slug || 'default'}`;
}

function loadNotebookPositions() {
  try {
    state.notebookPositions = parseNotebookPositionStore(
      window.localStorage.getItem(notebookPositionStorageKey()),
    );
  } catch {
    state.notebookPositions = emptyNotebookPositionStore();
  }
}

function markNbPositionEstablished(key) {
  if (key) state.notebookPositionEstablished.add(String(key));
}

function isNbPositionEstablished(key) {
  return state.notebookPositionEstablished.has(String(key));
}

// The first cell at least partly visible in #notebook-body: the topmost
// cell whose bottom edge is below the viewport top, with an 8px threshold
// so a 1px sliver does not count. Returns { index, id, fingerprint } or
// null when the body holds no cells (markdown note, empty notebook).
function firstVisibleNbCell() {
  const body = $('#notebook-body', view);
  if (!body || state.activeNoteKind !== 'ipynb' || !state.activeNotebook) return null;
  const cells = state.activeNotebook.cells || [];
  if (!cells.length) return null;
  const bodyTop = body.getBoundingClientRect().top;
  const els = $$('#nb-cells .nb-cell', body);
  for (const el of els) {
    const idx = Number(el.dataset.nbIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= cells.length) continue;
    if (el.getBoundingClientRect().bottom - bodyTop > 8) {
      const cell = cells[idx];
      return {
        index: idx,
        id: typeof cell.id === 'string' ? cell.id : undefined,
        fingerprint: notebookCellFingerprint(nbCellSource(cell)),
      };
    }
  }
  return null;
}

// Record the cell he is on right now, for the current notebook. The
// untouched-top guard (see above) keeps a fresh open from clobbering
// its stored cell. Only writes when the store actually changed.
function saveNotebookPositionNow() {
  const key = state.activeNoteKind === 'ipynb' && state.activeNotebook ? notebookKey() : null;
  if (!key) return;
  const cell = firstVisibleNbCell();
  if (!cell) return;
  if (cell.index === 0 && !isNbPositionEstablished(key)) return;
  const next = recordNotebookPosition(state.notebookPositions, { key, cell });
  const prevJson = JSON.stringify(state.notebookPositions);
  state.notebookPositions = next;
  if (JSON.stringify(next) === prevJson) return;
  try {
    window.localStorage.setItem(notebookPositionStorageKey(), JSON.stringify(next));
  } catch {
    // Storage unavailable — the position simply does not persist.
  }
}

// Debounced scroll save, tied to the notebook it was scheduled for: if
// he switched notebooks inside the 300ms window, the timer fires for a
// different notebook and must not write anything.
function scheduleNbPositionSave() {
  const key = notebookKey();
  markNbPositionEstablished(key);
  if (nbPositionSaveTimer) clearTimeout(nbPositionSaveTimer);
  nbPositionSaveKey = key;
  nbPositionSaveTimer = setTimeout(() => {
    nbPositionSaveTimer = null;
    if (notebookKey() !== nbPositionSaveKey) return;
    if (state.activeNoteKind !== 'ipynb' || !state.activeNotebook) return;
    saveNotebookPositionNow();
  }, 300);
}

function cancelNbPositionSave() {
  if (nbPositionSaveTimer) { clearTimeout(nbPositionSaveTimer); nbPositionSaveTimer = null; }
  nbPositionSaveKey = null;
}

// Attempt the pending open-restore: resolve the stored cell for the
// notebook the loaders just opened and scroll its top to the viewport
// top (minus 8px breathing room). Runs after fitCellEditors() settles
// the cell heights, so the cell tops are measured at their final
// positions. Returns false when there is nothing to restore (no stored
// cell, notebook changed underneath, or the pane is hidden so the cells
// measure 0 — the flag stays set and the next render retries).
function restorePendingNbPosition() {
  if (pendingNbPositionKey == null || pendingNbPositionKey !== notebookKey()) {
    pendingNbPositionKey = null;
    return false;
  }
  const key = pendingNbPositionKey;
  const cells = (state.activeNotebook?.cells || []).map((c) => ({
    id: typeof c.id === 'string' ? c.id : undefined,
    fingerprint: notebookCellFingerprint(nbCellSource(c)),
  }));
  const idx = resolveNotebookPosition(state.notebookPositions, key, cells);
  pendingNbPositionKey = null;
  if (idx == null) return false;
  const body = $('#notebook-body', view);
  const el = body?.querySelector(`#nb-cells .nb-cell[data-nb-index="${idx}"]`);
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  if (rect.height <= 0) { pendingNbPositionKey = key; return false; } // pane hidden: retry later
  body.scrollTop = rect.top - body.getBoundingClientRect().top + body.scrollTop - 8;
  markNbPositionEstablished(key);
  return true;
}

// The #notebook-body element is rebuilt on every renderNotebookPane, so
// a listener on the element itself would not survive — watch scrolls at
// the document level (capture phase, like the completion popup's watch)
// and filter by target instead. Registered once.
function watchNbPositionScroll() {
  if (nbPositionScrollWatch) return;
  nbPositionScrollWatch = true;
  document.addEventListener('scroll', (e) => {
    if (!e.target || e.target.id !== 'notebook-body') return;
    if (state.activeNoteKind !== 'ipynb' || !state.activeNotebook) return;
    scheduleNbPositionSave();
  }, true);
}

/* ---------------- Python code completion (Jedi-backed) ---------------- */
// IDE-style completion for code cells: Python via Jedi, JavaScript via
// the TypeScript compiler API, Java via a heuristic declaration parser
// (see POST /api/complete) — the popup is one reusable fixed-position
// element in document.body (never inside #notebook-body, so a
// re-render cannot strand it); it closes on Esc, blur, notebook
// scroll and any re-render.
// While open, typing filters the cached list by the current prefix;
// a new '.' (or Ctrl+Space) re-requests instead. Tab/Enter accept the
// selected row, ↑↓ move it. Tab is only intercepted while the popup
// is open with a selection — otherwise it keeps its default behavior
// (moves focus, as today; it never inserted a tab in these cells).
const NB_COMPLETE_DEBOUNCE_MS = 150;
const NB_COMPLETE_MAX_CTX_BYTES = 180 * 1024; // under the 200KB /api/complete cap
let nbCompletePopup = null;
let nbCompleteState = null; // {ta, cell, idx, items, filtered, sel}
let nbCompleteSeq = 0; // bumped on close/request: stale responses are ignored
let nbCompleteTimer = null;
let nbCompleteScrollWatch = false;

function nbCompleteEl() {
  if (nbCompletePopup) return nbCompletePopup;
  const el = document.createElement('div');
  el.className = 'nb-complete-popup';
  el.setAttribute('role', 'listbox');
  el.hidden = true;
  document.body.appendChild(el);
  nbCompletePopup = el;
  if (!nbCompleteScrollWatch) {
    nbCompleteScrollWatch = true;
    // The caret moves when the notebook scrolls, so the popup would
    // point at the wrong place — close it instead of chasing.
    document.addEventListener('scroll', (e) => {
      if (e.target && e.target.id === 'notebook-body') closeNbComplete();
    }, true);
  }
  return el;
}

function closeNbComplete() {
  nbCompleteSeq++; // invalidate any in-flight request
  if (nbCompleteTimer) { clearTimeout(nbCompleteTimer); nbCompleteTimer = null; }
  nbCompleteState = null;
  if (nbCompletePopup) nbCompletePopup.hidden = true;
}

// The identifier (if any) right before the caret: {start, prefix}, or
// null when the cursor is not in a completable position (after a space,
// '(', newline…). A bare word counts (Ctrl+Space case); right after a
// dot the prefix is '' and every member matches. `$` is a valid
// identifier character in JavaScript and Java.
function nbCompletePrefix(ta) {
  if (ta.selectionStart !== ta.selectionEnd) return null;
  const before = ta.value.slice(0, ta.selectionStart);
  if (!/[A-Za-z0-9_$.)\]]$/.test(before)) return null;
  const m = before.match(/([A-Za-z0-9_$]*)$/);
  const prefix = m ? m[1] : '';
  return { start: ta.selectionStart - prefix.length, prefix };
}

// The completion context: the current cell (live textarea value) plus
// every cell above it, joined with '\n' — so names defined earlier
// (imports, `model = nn.Linear(...)`) complete too. Over the byte cap
// (very large notebooks), keep the first two cells (imports usually
// live there) plus the most recent cells that fit, and the current
// cell. Returns {code, cellStart}: cellStart is the offset of the
// current cell inside code, so the cursor offset is cellStart +
// ta.selectionStart.
function nbCompletionContext(cells, idx, currentValue) {
  const sources = cells.slice(0, idx + 1)
    .map((c, i) => (i === idx ? currentValue : nbCellSource(c)));
  const byteLen = (s) => new TextEncoder().encode(s).length;
  const joined = sources.join('\n');
  if (byteLen(joined) <= NB_COMPLETE_MAX_CTX_BYTES) {
    let cellStart = 0;
    for (let i = 0; i < idx; i++) cellStart += sources[i].length + 1;
    return { code: joined, cellStart };
  }
  const keep = [0, 1].filter((i) => i < idx);
  let bytes = keep.reduce((n, i) => n + byteLen(sources[i]) + 1, 0)
    + byteLen(sources[idx]) + 1;
  const recent = [];
  for (let i = idx - 1; i >= 2; i--) {
    const b = byteLen(sources[i]) + 1;
    if (bytes + b > NB_COMPLETE_MAX_CTX_BYTES) break;
    recent.unshift(i);
    bytes += b;
  }
  const order = [...keep, ...recent, idx];
  let cellStart = 0;
  for (const i of order) {
    if (i === idx) break;
    cellStart += sources[i].length + 1;
  }
  return { code: order.map((i) => sources[i]).join('\n'), cellStart };
}

function nbCursorPos(code, offset) {
  const before = code.slice(0, offset);
  return {
    line: before.split('\n').length, // 1-based
    column: offset - (before.lastIndexOf('\n') + 1), // 0-based, chars before cursor
  };
}

async function requestNbComplete(ta, cell, idx, lang) {
  const mySeq = ++nbCompleteSeq;
  const nb = state.activeNotebook;
  if (!nb || !nb.cells) return;
  const { code, cellStart } = nbCompletionContext(nb.cells, idx, ta.value);
  const { line, column } = nbCursorPos(code, cellStart + ta.selectionStart);
  let data;
  try {
    data = await apiJson('/api/complete', 'POST', { language: lang, code, line, column });
  } catch { return; } // completion never breaks typing
  if (mySeq !== nbCompleteSeq) return; // superseded or closed meanwhile
  if (!ta.isConnected || document.activeElement !== ta) return;
  const items = Array.isArray(data?.completions) ? data.completions : [];
  if (!items.length) { closeNbComplete(); return; }
  openNbComplete(ta, cell, idx, items);
}

function scheduleNbComplete(ta, cell, idx, lang) {
  if (nbCompleteTimer) clearTimeout(nbCompleteTimer);
  nbCompleteTimer = setTimeout(() => { nbCompleteTimer = null; requestNbComplete(ta, cell, idx, lang); }, NB_COMPLETE_DEBOUNCE_MS);
}

function openNbComplete(ta, cell, idx, items) {
  clearNbGhost(ta); // the popup replaces the ghost
  const pre = nbCompletePrefix(ta);
  const p = (pre ? pre.prefix : '').toLowerCase();
  const filtered = items.filter((it) => String(it.name || '').toLowerCase().startsWith(p));
  if (!filtered.length) { closeNbComplete(); return; }
  nbCompleteState = { ta, cell, idx, items, filtered, sel: 0 };
  renderNbCompleteRows();
  positionNbComplete(ta);
  nbCompleteEl().hidden = false;
}

function filterNbComplete(ta) {
  const st = nbCompleteState;
  if (!st || st.ta !== ta) return;
  const pre = nbCompletePrefix(ta);
  if (!pre) { closeNbComplete(); return; }
  const p = pre.prefix.toLowerCase();
  st.filtered = st.items.filter((it) => String(it.name || '').toLowerCase().startsWith(p));
  if (!st.filtered.length) { closeNbComplete(); return; }
  if (st.sel >= st.filtered.length) st.sel = 0;
  renderNbCompleteRows();
  positionNbComplete(ta);
}

function renderNbCompleteRows() {
  const st = nbCompleteState;
  const el = nbCompleteEl();
  el.innerHTML = '';
  if (!st) return;
  st.filtered.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'nb-complete-row' + (i === st.sel ? ' selected' : '');
    row.setAttribute('role', 'option');
    row.innerHTML = `<span class="nb-complete-name">${esc(item.name)}</span>`
      + `<span class="nb-complete-type">${esc(item.type || '')}</span>`
      + `<span class="nb-complete-desc">${esc(item.description || '')}</span>`;
    // mousedown (not click): it fires before the textarea's blur, so
    // the accept lands even with the blur-dismiss timer running.
    row.addEventListener('mousedown', (e) => { e.preventDefault(); acceptNbComplete(item); });
    row.addEventListener('mouseover', () => { st.sel = i; renderNbCompleteRows(); });
    el.appendChild(row);
  });
}

// Caret position in viewport coordinates, via a mirror div with the
// textarea's exact font/padding/width: the marker span at the end of
// the text up to the caret gives the caret's offset in the unscrolled
// text; subtract the textarea's scroll to land in the viewport.
function caretCoords(ta) {
  const cs = getComputedStyle(ta);
  const mirror = document.createElement('div');
  const ms = mirror.style;
  ms.position = 'absolute';
  ms.top = '0';
  ms.left = '-9999px';
  ms.visibility = 'hidden';
  ms.whiteSpace = 'pre-wrap';
  ms.wordWrap = 'break-word';
  ms.overflowWrap = 'break-word';
  ms.width = `${ta.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)}px`;
  ms.font = cs.font;
  ms.lineHeight = cs.lineHeight;
  ms.letterSpacing = cs.letterSpacing;
  ms.tabSize = cs.tabSize;
  ms.padding = cs.padding;
  ms.border = cs.border;
  mirror.textContent = ta.value.slice(0, ta.selectionStart);
  const marker = document.createElement('span');
  marker.textContent = '\u200b';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const mRect = mirror.getBoundingClientRect();
  const kRect = marker.getBoundingClientRect();
  const taRect = ta.getBoundingClientRect();
  document.body.removeChild(mirror);
  return {
    top: taRect.top + (kRect.top - mRect.top) - ta.scrollTop,
    left: taRect.left + (kRect.left - mRect.left) - ta.scrollLeft,
  };
}

function positionNbComplete(ta) {
  const el = nbCompleteEl();
  const coords = caretCoords(ta);
  const cs = getComputedStyle(ta);
  const lineHeight = parseFloat(cs.lineHeight) || 20;
  const popH = Math.min(240, el.scrollHeight || 240);
  let top = coords.top + lineHeight + 4;
  let left = coords.left;
  const maxLeft = window.innerWidth - 400;
  if (left > maxLeft) left = Math.max(8, maxLeft);
  if (top + popH > window.innerHeight - 8) { // flip above the caret
    top = coords.top - popH - 4;
    if (top < 8) top = 8;
  }
  el.style.top = `${top}px`;
  el.style.left = `${left}px`;
}

function acceptNbComplete(item) {
  const st = nbCompleteState;
  if (!st) return;
  const ta = st.ta;
  if (!ta.isConnected) { closeNbComplete(); return; }
  const pre = nbCompletePrefix(ta);
  if (!pre) { closeNbComplete(); return; }
  ta.value = ta.value.slice(0, pre.start) + item.name + ta.value.slice(ta.selectionStart);
  const pos = pre.start + item.name.length;
  ta.selectionStart = ta.selectionEnd = pos;
  closeNbComplete();
  ta.focus();
  // The input event drives autosave + highlight + auto-grow, like typing.
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

// Wire completion onto one code-cell textarea.
function attachNbComplete(ta, cell, idx, lang) {
  ta.addEventListener('input', (e) => {
    if (nbCompleteState && nbCompleteState.ta === ta) {
      // Popup open: narrow it, re-request on a new '.', close on
      // anything that leaves the expression (space, paren, newline).
      if (e.data === '.') { scheduleNbComplete(ta, cell, idx, lang); return; }
      if (e.data && /^[\w$]$/.test(e.data)) { filterNbComplete(ta); return; }
      if (e.inputType && e.inputType.startsWith('deleteContent')) { filterNbComplete(ta); return; }
      closeNbComplete();
      return;
    }
    // Popup closed: a '.' after an identifier/subscript/call opens it.
    const before = ta.value.slice(0, ta.selectionStart);
    if (!/[A-Za-z0-9_$)\]]\.$/.test(before)) return;
    scheduleNbComplete(ta, cell, idx, lang);
  });
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === ' ') {
      e.preventDefault();
      clearNbGhost(ta);
      requestNbComplete(ta, cell, idx, lang);
      return;
    }
    const st = nbCompleteState;
    if (st && st.ta === ta) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        st.sel = Math.min(st.sel + 1, st.filtered.length - 1);
        renderNbCompleteRows();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        st.sel = Math.max(st.sel - 1, 0);
        renderNbCompleteRows();
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = st.filtered[st.sel];
        if (item) acceptNbComplete(item);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeNbComplete();
      }
      return;
    }
    // No popup for this textarea: Escape dismisses a ghost only, Tab
    // accepts a ghost, otherwise Tab indents (Shift+Tab outdents).
    // Before this, Tab fell through to the browser default (focus moved
    // to the Run button) — the "Tab doesn't work" complaint.
    if (e.key === 'Escape' && nbGhostFor(ta)) {
      e.preventDefault();
      clearNbGhost(ta);
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      if (acceptNbGhost(ta)) return;
      indentNbSelection(ta, e.shiftKey);
    }
  });
  // Delayed close: a mousedown on a popup row still lands first.
  ta.addEventListener('blur', () => {
    setTimeout(() => { if (document.activeElement !== ta) closeNbComplete(); }, 150);
  });
}

/* ---------------- Tab indentation (every cell editor) ---------------- */
// Tab inserts 4 spaces at the caret (replacing a single-line selection);
// when the selection spans lines, every selected line is indented by 4
// spaces and the selection keeps covering the same text. Shift+Tab
// removes up to 4 leading spaces per selected line. After the edit an
// 'input' event is dispatched so autosave + highlight + auto-grow run,
// exactly like typing.
function indentNbSelection(ta, outdent) {
  const value = ta.value;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const startLineStart = value.lastIndexOf('\n', start - 1) + 1;
  // The line the selection ends on — when end sits exactly at a line
  // start, that line is not part of the selection.
  const endLineStart = end > start ? value.lastIndexOf('\n', end - 1) + 1 : startLineStart;
  if (startLineStart === endLineStart) {
    if (!outdent) {
      ta.value = value.slice(0, start) + '    ' + value.slice(end);
      ta.selectionStart = ta.selectionEnd = start + 4;
    } else {
      const m = /^ {1,4}/.exec(value.slice(startLineStart));
      if (!m) return;
      const n = m[0].length;
      ta.value = value.slice(0, startLineStart) + value.slice(startLineStart + n);
      const ns = Math.max(startLineStart, start - n);
      ta.selectionStart = ns;
      ta.selectionEnd = Math.max(ns, end - n);
    }
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }
  // Multi-line: every line start strictly before `end` is selected.
  const lineStarts = [];
  for (let p = startLineStart; p < end; p = value.indexOf('\n', p) + 1) {
    lineStarts.push(p);
    if (value.indexOf('\n', p) === -1) break;
  }
  if (!lineStarts.length) return;
  let text = value;
  let removedTotal = 0;
  let removedBeforeStart = 0;
  // Last line first, so earlier line offsets stay valid.
  for (let i = lineStarts.length - 1; i >= 0; i--) {
    const p = lineStarts[i];
    if (!outdent) {
      text = text.slice(0, p) + '    ' + text.slice(p);
    } else {
      const m = /^ {1,4}/.exec(text.slice(p));
      if (!m) continue;
      const n = m[0].length;
      text = text.slice(0, p) + text.slice(p + n);
      removedTotal += n;
      if (i === 0) removedBeforeStart = n;
    }
  }
  ta.value = text;
  if (!outdent) {
    ta.selectionStart = start + 4;
    ta.selectionEnd = end + 4 * lineStarts.length;
  } else {
    const ns = Math.max(lineStarts[0], start - removedBeforeStart);
    ta.selectionStart = ns;
    ta.selectionEnd = Math.max(ns, end - removedTotal);
  }
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

/* ---------------- inline ghost completion (LLM, Python / JavaScript / Java) ---------------- */
// Ghost text: the rest of the current line, suggested by the LLM and shown
// dimmed right after the caret in the highlight overlay. The textarea
// value never holds the ghost — it lives only in nbGhostState and is
// painted by syncCodeHighlight, which re-validates it on every render
// (caret still at the ghost offset, text before it unchanged); any edit,
// caret move or blur drops it. Tab accepts it; Escape dismisses it.
const NB_GHOST_DEBOUNCE_MS = 600;
let nbGhostState = null; // {ta, cell, idx, text, offset, before}
let nbGhostTimer = null;
let nbGhostSeq = 0; // bumped on cancel/request: stale responses are ignored
let nbGhostSuppressNext = false; // set by a Tab-accept: its input event must not re-request

// The live ghost for this textarea, or null (a stale one is dropped).
function nbGhostFor(ta) {
  const g = nbGhostState;
  if (!g || g.ta !== ta) return null;
  if (ta.selectionStart !== g.offset || ta.selectionEnd !== g.offset) { nbGhostState = null; return null; }
  if (ta.value.slice(0, g.offset) !== g.before) { nbGhostState = null; return null; }
  return g.text;
}

function clearNbGhost(ta) {
  const had = nbGhostState !== null || nbGhostTimer !== null;
  if (nbGhostTimer) { clearTimeout(nbGhostTimer); nbGhostTimer = null; }
  nbGhostSeq++;
  if (nbGhostState && nbGhostState.ta === ta) nbGhostState = null;
  if (had && ta && ta.isConnected) syncCodeHighlight(ta);
}

function scheduleNbGhost(ta, cell, idx, lang) {
  if (nbGhostTimer) clearTimeout(nbGhostTimer);
  nbGhostTimer = setTimeout(() => { nbGhostTimer = null; requestNbGhost(ta, cell, idx, lang); }, NB_GHOST_DEBOUNCE_MS);
}

async function requestNbGhost(ta, cell, idx, lang) {
  const mySeq = ++nbGhostSeq;
  if (!ta.isConnected || document.activeElement !== ta) return;
  // Only at the end of the line's typed content, with the completion
  // popup closed and no ghost already showing.
  if (ta.selectionStart !== ta.selectionEnd) return;
  const pos = ta.selectionStart;
  if (pos < ta.value.length && ta.value[pos] !== '\n') return;
  if (nbCompleteState && nbCompleteState.ta === ta) return;
  if (nbGhostFor(ta)) return;
  const nb = state.activeNotebook;
  if (!nb || !nb.cells) return;
  const { code, cellStart } = nbCompletionContext(nb.cells, idx, ta.value);
  const { line, column } = nbCursorPos(code, cellStart + ta.selectionStart);
  let data;
  try {
    data = await apiJson('/api/inline-suggest', 'POST', { language: lang, code, line, column });
  } catch { return; } // a suggestion never breaks typing
  if (mySeq !== nbGhostSeq) return; // superseded or cancelled meanwhile
  if (!ta.isConnected || document.activeElement !== ta) return;
  if (ta.selectionStart !== pos || ta.selectionEnd !== pos) return; // caret moved on
  if (nbCompleteState && nbCompleteState.ta === ta) return; // popup opened meanwhile
  const text = typeof data?.suggestion === 'string' ? data.suggestion : '';
  if (!text) return;
  nbGhostState = { ta, cell, idx, text, offset: pos, before: ta.value.slice(0, pos) };
  syncCodeHighlight(ta);
}

// Insert the ghost at the caret. Returns false when there is none.
function acceptNbGhost(ta) {
  const text = nbGhostFor(ta);
  if (!text) return false;
  const pos = nbGhostState.offset;
  nbGhostState = null;
  if (nbGhostTimer) { clearTimeout(nbGhostTimer); nbGhostTimer = null; }
  nbGhostSeq++; // cancel any in-flight request
  ta.value = ta.value.slice(0, pos) + text + ta.value.slice(pos);
  ta.selectionStart = ta.selectionEnd = pos + text.length;
  // The input event drives autosave + highlight like typing; suppress
  // the re-request it would otherwise schedule — the accept itself must
  // not immediately ask for the next chunk.
  nbGhostSuppressNext = true;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

// Wire ghost completion onto one code-cell textarea. The input
// listener runs after the main + completion ones: the highlight already
// re-painted (dropping a stale ghost), so this only cancels in-flight
// requests and re-arms the idle timer.
function attachNbGhost(ta, cell, idx, lang) {
  ta.addEventListener('input', () => {
    nbGhostSeq++;
    if (nbGhostTimer) { clearTimeout(nbGhostTimer); nbGhostTimer = null; }
    nbGhostState = null;
    if (nbGhostSuppressNext) { nbGhostSuppressNext = false; return; }
    scheduleNbGhost(ta, cell, idx, lang);
  });
  // A caret move with no edit leaves no input event — drop the ghost so
  // it never sits at a stale position.
  ta.addEventListener('keyup', (e) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) clearNbGhost(ta);
  });
  ta.addEventListener('click', () => clearNbGhost(ta));
  ta.addEventListener('blur', () => clearNbGhost(ta));
}

/* Tab indentation for editor textareas without completion: code cells
   that are not Python, and markdown cell editors. (Python cells get the
   same behaviour inside attachNbComplete, after popup/ghost accept.) */
function attachNbTabIndent(ta) {
  ta.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    indentNbSelection(ta, e.shiftKey);
  });
}

function renderIpynbBody(body) {
  const nb = state.activeNotebook;
  const lang = nb?.metadata?.language_info?.name
    || nb?.metadata?.kernelspec?.language || 'python';
  // The export selection belongs to one notebook; a different notebook
  // starts with an empty selection.
  if (state.exportSelectionFor !== notebookKey()) {
    state.exportSelection = new Set();
    state.exportSelectionFor = notebookKey();
  }
  // One toolbar row above the cells: whole-notebook export (.ipynb /
  // Markdown) + Undo + Run all (Run all not for Java — cells cannot
  // share one session), at the TOP RIGHT with breathing room. Selected-
  // cell export lives at the cell level (a rail button beside each code
  // cell). Stop sits in the running cell's foot row (Python only),
  // mirrored in this row while a cell executes; the row is sticky, so
  // Stop and the ↓ Cell N jump stay reachable scrolled down.
  // Undo covers this notebook's edits, adds, deletes and Code AI
  // Applies — never runs. Disabled while its stack is empty.
  const runAllRow = `
    <div class="nb-runall-row">
      <span class="save-status" id="nb-runall-status"></span>
      <button type="button" id="nb-jump-running" title="Jump to the running cell" hidden>↓ Cell 1</button>
      <button type="button" id="nb-stop-running" title="Stop the running cell (session and variables survive)" hidden>■ Stop</button>
      <button type="button" id="nb-export-ipynb"
        title="Download this notebook as a .ipynb file">Export .ipynb</button>
      <button type="button" id="nb-export-markdown"
        title="Download this notebook as Markdown, outputs included (ZIP when it has plots)">Export Markdown</button>
      <button type="button" id="nb-undo" title="Undo the last change in this notebook"
        ${(nbUndoStack().length || nbEditBaselines.hasUncommittedChange()) ? '' : 'disabled'}>Undo</button>
      ${lang === 'java' ? '' : `<button type="button" class="run-btn" id="nb-run-all"
        title="Run all code cells top to bottom in one shared session">▶ Run all</button>`}
    </div>`;
  body.innerHTML = `${runAllRow}<div class="nb-cells" id="nb-cells"></div>`;
  const jumpRunningBtn = $('#nb-jump-running', body);
  if (jumpRunningBtn) {
    jumpRunningBtn.addEventListener('click', jumpToRunningNbCell);
  }
  const stopRunningBtn = $('#nb-stop-running', body);
  if (stopRunningBtn) {
    stopRunningBtn.addEventListener('click', () => stopNbRun());
  }
  const exportIpynbBtn = $('#nb-export-ipynb', body);
  if (exportIpynbBtn) {
    exportIpynbBtn.addEventListener('click', () => exportWholeNotebook('ipynb'));
  }
  const exportMarkdownBtn = $('#nb-export-markdown', body);
  if (exportMarkdownBtn) {
    exportMarkdownBtn.addEventListener('click', () => exportWholeNotebook('markdown'));
  }
  const undoBtn = $('#nb-undo', body);
  if (undoBtn) {
    undoBtn.addEventListener('click', () => undoNotebook());
  }
  const runAllBtn = $('#nb-run-all', body);
  if (runAllBtn) {
    runAllBtn.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.textContent = 'Running…';
      await runNotebookCells(codeCellsUpTo(Infinity), $('#nb-runall-status', body));
      btn.textContent = '▶ Run all';
    });
  }
  const wrap = $('#nb-cells', body);

  nb.cells.forEach((cell, idx) => {
    const cellEl = document.createElement('div');
    cellEl.className = 'nb-cell';
    cellEl.dataset.nbIndex = String(idx);
    if (cell.cell_type === 'markdown') {
      cellEl.innerHTML = `
      <div class="nb-cell-card">
        <div class="nb-cell-head"><span class="nb-cell-num">#${idx + 1}</span><span>Markdown</span><span class="spacer"></span>
          <button type="button" class="rail-btn rail-btn-ai" data-cell-ai-md="${idx}" title="Ask Markdown AI about this cell">✨ AI</button>
          <button type="button" data-md-edit="${idx}">Edit</button>
          <button type="button" data-cell-del="${idx}">Delete</button></div>
        <div class="md-preview" data-md-view="${idx}"></div>
        <div data-md-editor="${idx}" hidden>
          <textarea class="md-editor" rows="6" spellcheck="false"></textarea>
          <div class="nb-cell-resize" data-cell-resize="${idx}" title="Drag to resize"><span aria-hidden="true">⋯</span></div>
        </div>
      </div>`;
      const viewEl = $(`[data-md-view="${idx}"]`, cellEl);
      renderMdPreview(viewEl, nbCellSource(cell));
      // Head row: ✨ AI pins this cell as the Markdown AI target; Edit
      // opens the editor for the cell's own text; Delete removes it (same
      // confirm + undo + scroll-hold behaviour as code cells).
      $(`[data-cell-ai-md="${idx}"]`, cellEl).addEventListener('click', () => pinAiMdTarget(idx));
      const editBtn = $(`[data-md-edit="${idx}"]`, cellEl);
      const editorWrap = $(`[data-md-editor="${idx}"]`, cellEl);
      const ta = $('textarea', editorWrap);
      ta.value = nbCellSource(cell);
      ta.dataset.cellIdx = String(idx);
      attachCellResize($('.nb-cell-resize', editorWrap), ta, cell);
      ta.addEventListener('input', () => autoGrowCellEditor(ta));
      attachNbTabIndent(ta); // Tab indents here too, not just code cells
      editBtn.addEventListener('click', () => {
        const editing = editorWrap.hidden;
        editorWrap.hidden = !editing;
        viewEl.hidden = editing;
        editBtn.textContent = editing ? 'Done' : 'Edit';
        if (!editing) {
          setNbCellSource(cell, ta.value);
          commitNbEdit(cell); // one undo step for the whole edit session
          renderMdPreview(viewEl, ta.value);
          saveNotebook();
        } else {
          nbEditBaselines.begin(cell, nbCellSource(cell));
          autoGrowCellEditor(ta);
          ta.focus();
        }
      });
      $(`[data-cell-del="${idx}"]`, cellEl).addEventListener('click', async () => {
        if (!window.confirm('Delete this cell?')) return;
        commitAllNbEdits();
        pushUndoEntry(nbUndoStack(), deleteUndoEntry({ cell: nb.cells[idx], index: idx }));
        nb.cells.splice(idx, 1);
        state.exportSelection = new Set(); // indexes shift — drop the selection
        captureNbScrollTop();
        await saveNotebook();
        renderNotebookBody();
      });
    } else {
      // Code cell: editable source, Run button, outputs area. The head row
      // carries the per-cell actions in one line: ✨ AI pins this cell as
      // the Code AI target, Export starts the export flow for this cell,
      // Delete removes it.
      cellEl.innerHTML = `
      <div class="nb-cell-card">
        <div class="nb-cell-head"><span class="nb-cell-num">#${idx + 1}</span><span class="nb-run-state" data-cell-run-state="${idx}"></span><label class="nb-export-check" title="Select for Markdown export">
            <input type="checkbox" data-cell-select="${idx}" ${state.exportSelection.has(idx) ? 'checked' : ''}> Export</label>
          <span>Code · ${esc(lang)}</span><span class="spacer"></span>
          <button type="button" class="rail-btn rail-btn-ai" data-cell-ai="${idx}" title="Ask Code AI about this cell">✨ AI</button>
          <button type="button" class="rail-btn" data-cell-export="${idx}" title="Export this cell to Markdown">Export</button>
          <button type="button" data-cell-del="${idx}">Delete</button></div>
        <div class="nb-code-wrap"><pre class="nb-code-hl" aria-hidden="true"><code></code></pre><textarea class="nb-code-source" spellcheck="false"></textarea></div>
        <div class="nb-cell-resize" data-cell-resize="${idx}" title="Drag to resize"><span aria-hidden="true">⋯</span></div>
        <div class="nb-cell-foot">
          <button type="button" class="run-btn" data-cell-run="${idx}">▶ Run</button>
          ${lang === 'python' ? `<button type="button" data-cell-stop="${idx}" title="Stop this cell (session and variables survive)" hidden>■ Stop</button>` : ''}
          ${lang === 'java' ? '' : `<button type="button" class="run-btn" data-cell-run-above="${idx}" title="${lang === 'python' ? 'Restart the session, then run this cell and every code cell above it in a fresh session' : 'Run this cell and every code cell above it in one shared session'}">▶ Run all above</button>`}
          <span class="save-status" data-cell-status="${idx}"></span>
        </div>
        <div class="nb-output" data-cell-output="${idx}"></div>
      </div>`;
      $(`[data-cell-select="${idx}"]`, cellEl).addEventListener('change', (e) => {
        if (e.currentTarget.checked) state.exportSelection.add(idx);
        else state.exportSelection.delete(idx);
      });
      // Head row: ✨ AI pins this cell as the Code AI target; Export selects
      // this cell and opens the export picker for it.
      $(`[data-cell-ai="${idx}"]`, cellEl).addEventListener('click', () => pinAiCodeTarget(idx));
      $(`[data-cell-export="${idx}"]`, cellEl).addEventListener('click', () => {
        state.exportSelection.add(idx);
        const cb = $(`[data-cell-select="${idx}"]`, cellEl);
        if (cb) cb.checked = true;
        exportSelectedCells();
      });
      const ta = $('.nb-code-source', cellEl);
      ta.value = nbCellSource(cell);
      ta.dataset.cellIdx = String(idx);
      syncCodeHighlight(ta); // paint the highlight overlay for the initial source
      attachCellResize($('.nb-cell-resize', cellEl), ta, cell);
      ta.addEventListener('input', () => { setNbCellSource(cell, ta.value); autoGrowCellEditor(ta); syncCodeHighlight(ta); syncNbUndoButton(); });
      // The overlay <pre> scrolls with the textarea (it has overflow
      // hidden, so only the scroll position is mirrored — no re-highlight).
      ta.addEventListener('scroll', () => {
        const pre = $('.nb-code-hl', ta.closest('.nb-code-wrap'));
        if (pre) { pre.scrollTop = ta.scrollTop; pre.scrollLeft = ta.scrollLeft; }
      });
      ta.addEventListener('blur', () => { commitNbEdit(cell); saveNotebook(); });
      ta.addEventListener('focus', () => { state.editorFocused = true; nbEditBaselines.begin(cell, nbCellSource(cell)); });
      ta.addEventListener('blur', () => { state.editorFocused = false; });
      // Code completion (popup) + inline ghost for every runnable
      // language; other languages get Tab indent only.
      if (lang === 'python' || lang === 'javascript' || lang === 'java') {
        attachNbComplete(ta, cell, idx, lang);
        attachNbGhost(ta, cell, idx, lang);
      } else attachNbTabIndent(ta);
      renderCellOutputs($(`[data-cell-output="${idx}"]`, cellEl), cell);
      $(`[data-cell-run="${idx}"]`, cellEl).addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const status = $(`[data-cell-status="${idx}"]`, cellEl);
        btn.disabled = true;
        btn.textContent = 'Running…';
        status.textContent = '';
        nbRunBusyCount += 1; // other cells' run buttons disabled too
        if (lang === 'python') beginNbRun(notebookExecuteContext(), idx);
        else syncNbStopButtons();
        try {
          const result = await runCode(lang, nbCellSource(cell), notebookExecuteContext());
          cell.outputs = outputsFromExecuteResult(result);
          cell.execution_count = ++state.execCounter;
          renderCellOutputs($(`[data-cell-output="${idx}"]`, cellEl), cell);
          await saveNotebook(); // outputs persist in the notebook file
        } catch (err) {
          cell.outputs = [{ output_type: 'stream', name: 'stderr', text: err.message }];
          renderCellOutputs($(`[data-cell-output="${idx}"]`, cellEl), cell);
          status.textContent = 'Run failed';
        }
        nbRunBusyCount -= 1;
        if (lang === 'python') endNbRun();
        else syncNbStopButtons();
        btn.disabled = false;
        btn.textContent = '▶ Run';
      });
      const stopBtn = $(`[data-cell-stop="${idx}"]`, cellEl);
      if (stopBtn) stopBtn.addEventListener('click', () => stopNbRun());
      const runAboveBtn = $(`[data-cell-run-above="${idx}"]`, cellEl);
      if (runAboveBtn) {
        runAboveBtn.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          const status = $(`[data-cell-status="${idx}"]`, cellEl);
          btn.textContent = 'Running…';
          await runNotebookCells(codeCellsUpTo(idx), status, { restart: true });
          btn.textContent = '▶ Run all above';
        });
      }
      $(`[data-cell-del="${idx}"]`, cellEl).addEventListener('click', async () => {
        if (!window.confirm('Delete this cell?')) return;
        commitAllNbEdits();
        pushUndoEntry(nbUndoStack(), deleteUndoEntry({ cell: nb.cells[idx], index: idx }));
        nb.cells.splice(idx, 1);
        state.exportSelection = new Set(); // indexes shift — drop the selection
        captureNbScrollTop();
        await saveNotebook();
        renderNotebookBody();
      });
    }
    wrap.appendChild(cellEl);

    // Per-cell add buttons.
    const addRow = document.createElement('div');
    addRow.className = 'nb-add-row';
    addRow.innerHTML = `
      <button type="button" data-add-md="${idx}">+ Markdown cell</button>
      <button type="button" data-add-code="${idx}">+ Code cell</button>`;
    $(`[data-add-md="${idx}"]`, addRow).addEventListener('click', () => {
      const newCell = { cell_type: 'markdown', metadata: {}, source: '' };
      nb.cells.splice(idx + 1, 0, newCell);
      commitAllNbEdits();
      pushUndoEntry(nbUndoStack(), addUndoEntry({ cell: newCell }));
      state.exportSelection = new Set(); // indexes shift — drop the selection
      captureNbScrollTop();
      saveNotebook().then(() => renderNotebookBody());
    });
    $(`[data-add-code="${idx}"]`, addRow).addEventListener('click', () => {
      const newCell = { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: '' };
      nb.cells.splice(idx + 1, 0, newCell);
      commitAllNbEdits();
      pushUndoEntry(nbUndoStack(), addUndoEntry({ cell: newCell }));
      state.exportSelection = new Set(); // indexes shift — drop the selection
      captureNbScrollTop();
      saveNotebook().then(() => renderNotebookBody());
    });
    wrap.appendChild(addRow);
  });

  // No bottom add row: it duplicated the last cell's per-cell row (the
  // last cell's "add after" IS "append at the end"). The only notebook
  // with no per-cell row is an empty one (every cell deleted) — keep a
  // single add row there, or the notebook would have no way to grow.
  if (!nb.cells.length) {
    const emptyRow = document.createElement('div');
    emptyRow.className = 'nb-add-row';
    const addFirstCell = (cellType) => {
      const newCell = cellType === 'markdown'
        ? { cell_type: 'markdown', metadata: {}, source: '' }
        : { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: '' };
      nb.cells.push(newCell);
      commitAllNbEdits();
      pushUndoEntry(nbUndoStack(), addUndoEntry({ cell: newCell }));
      captureNbScrollTop();
      saveNotebook().then(() => renderNotebookBody());
    };
    for (const [label, cellType] of [['+ Markdown cell', 'markdown'], ['+ Code cell', 'code']]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.addEventListener('click', () => addFirstCell(cellType));
      emptyRow.appendChild(btn);
    }
    wrap.appendChild(emptyRow);
  }
  syncNbStopButtons(); // a re-render mid-run keeps the live Stop state
  // Fit every cell editor NOW that the cells are in the DOM: measuring
  // scrollHeight before appendChild returns 0, so the per-cell fit
  // above could never run at render time — only the input listener
  // fitted, which is why lab notebooks opened from the picker (whose
  // cells arrive with multi-line content) stayed at the ~88px CSS
  // minimum with an inner scrollbar. Cells in a hidden pane measure
  // 0 and are re-fit by applyReaderLayout when the pane reappears.
  fitCellEditors();
  markAiTargetCell(); // re-apply the pinned-target outline after a re-render
  // Restore the pre-add scroll position (see captureNbScrollTop): the
  // rebuild re-laid out every cell, so scrollTop drifted.
  if (pendingNbScrollTop != null) {
    body.scrollTop = pendingNbScrollTop;
    pendingNbScrollTop = null;
    pendingNbPositionKey = null; // an in-session scroll owns the view, not the stored cell
  } else {
    // Notebook open only (the loaders set pendingNbPositionKey):
    // return to the cell he was on last time. Re-renders never set the
    // flag, so add/delete/AI Apply never jump the view.
    restorePendingNbPosition();
  }
}

function outputsFromExecuteResult(result) {
  // Map {stdout, stderr, images} onto nbformat outputs without duplicating
  // text: stdout/stderr become stream outputs, images become display_data.
  // A run that found its Python session restarted says so first, as a
  // stderr stream, so the loss is visible in the cell and persists in
  // the saved notebook.
  const outputs = [];
  if (result.sessionRestarted) {
    outputs.push({ output_type: 'stream', name: 'stderr', text: 'Session restarted — variables from earlier cells were lost.\n' });
  }
  if (result.stdout) {
    outputs.push({ output_type: 'stream', name: 'stdout', text: result.stdout });
  }
  if (result.stderr) {
    outputs.push({ output_type: 'stream', name: 'stderr', text: result.stderr });
  }
  if (Array.isArray(result.images)) {
    result.images.forEach((img) => {
      if (img && img.data) {
        outputs.push({
          output_type: 'display_data',
          metadata: {},
          data: { 'image/png': img.data },
        });
      }
    });
  }
  return outputs;
}

function renderCellOutputs(el, cell) {
  if (!el) return;
  const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
  let html = '';
  outputs.forEach((o) => {
    if (o.output_type === 'stream') {
      const cls = o.name === 'stderr' ? ' style="color:#b3261e"' : '';
      html += `<span${cls}>${esc(o.text || '')}</span>`;
    } else if (o.output_type === 'execute_result' || o.output_type === 'display_data') {
      const data = o.data || {};
      if (data['image/png']) {
        html += `<img src="data:image/png;base64,${data['image/png']}" alt="cell output image">`;
      }
      if (data['text/plain']) html += esc(data['text/plain']);
    } else if (o.output_type === 'error') {
      html += `<span style="color:#b3261e">${esc([o.ename, o.evalue].filter(Boolean).join(': '))}</span>`;
      if (Array.isArray(o.traceback)) html += esc(o.traceback.join('\n'));
    }
  });
  // A cell that ran successfully but produced nothing shows the same
  // placeholder as the markdown-preview run path. Never-run cells keep
  // execution_count null, so stored empty outputs stay blank.
  if (!html && cell.execution_count != null) {
    html = '<span style="color:#8a7a68">(no output)</span>';
  }
  el.innerHTML = html;
}

/* ---------------- on-demand AI notes + cell export ---------------- */

// A stable key for the current notebook (note, lab or section tab): one
// AI thread and one export selection per notebook.
function notebookKey() {
  if (state.activeTabKind === 'lab' && state.activeLab) {
    return `lab:${state.activeLab.chapter}/${state.activeLab.name}`;
  }
  if (state.activeTabKind === 'section' && state.activeSection) {
    return `section:${state.activeSection.sectionId}/${state.activeSection.name}`;
  }
  return `note:${state.activeNoteName}`;
}

function notebookDisplayName() {
  if (state.activeTabKind === 'lab' && state.activeLab) return labDisplayName(state.activeLab.name);
  if (state.activeTabKind === 'section' && state.activeSection) return labDisplayName(state.activeSection.name);
  return String(state.activeNoteName || 'notebook').replace(/\.(ipynb|md)$/i, '');
}

/* The outline chapter the reader is on (null when none — e.g. a video
   project, or a heading-only nav). The AI request uses the outline title
   verbatim so the server can match it against the stored outline. */
function activeOutlineChapter() {
  if (!state.activeChapter) return null;
  return (state.outline || []).find((ch) => normalizeHeading(ch.title) === state.activeChapter) || null;
}

/* Display title for the context line: the outline chapter, else the active
   note heading, else null. */
function activeChapterTitle() {
  const ch = activeOutlineChapter();
  if (ch) return ch.title;
  const h = notesMdHeadings().find((hh) => hh.norm === state.activeChapter)
    || (state.headings || []).find((hh) => hh.norm === state.activeChapter);
  return h ? h.text : null;
}

/* One context sentence for the AI panel, from the material currently being
   read (left pane source + page). Book PDF -> the chapter's text; Slides
   tab -> the deck around the current slide; Preview tab -> the chapter. */
function aiContextText() {
  const reading = currentReadingPage();
  const ch = activeOutlineChapter();
  if (reading && reading.sourceId !== PAGE_ANCHOR_SOURCE_BOOK) {
    const mat = (state.materials || []).find((m) => String(m.id) === String(reading.sourceId));
    if (String(mat?.kind || '').toLowerCase() === 'slides') {
      return `Context: ${activeSourceLabel()} (slide ${reading.page}) — the AI reads this deck around the current slide.`;
    }
    return `Context: ${activeSourceLabel()} (p. ${reading.page}) — the AI reads this document around the current page.`;
  }
  if (ch) {
    return `Context: ${ch.title}${ch.page != null ? ` (p. ${ch.page})` : ''} — the AI reads this chapter's PDF text.`;
  }
  const title = activeChapterTitle();
  if (title) {
    return `Context: ${title} — no PDF chapter text for it; the AI works from your request (and your notes, if included) only.`;
  }
  return 'Context: no chapter selected — the AI works from your request only.';
}

/* Record the page/slide being read as a recent impression (session-only,
   last 5 minutes — see public/recentImpressions.js). The Page anchor
   quick action offers these in a dropdown. */
function noteReadingImpression() {
  const reading = currentReadingPage();
  if (!reading) return;
  state.recentImpressions = recordImpression(state.recentImpressions, reading);
}

/* What an impression label needs: the chapter for a book page, the
   material for a deck/PDF page. The chapter resolves against the book's
   outline, so it is omitted while an extra PDF is showing (its outline
   is loaded in place of the book's). */
function impressionMeta(entry) {
  if (!entry) return {};
  if (entry.sourceId === PAGE_ANCHOR_SOURCE_BOOK) {
    if (state.pdfSourceId && state.pdfSourceId !== PAGE_ANCHOR_SOURCE_BOOK) return {};
    const ch = chapterForPage(entry.page);
    return { chapterTitle: ch ? ch.title : null };
  }
  const material = (state.materials || []).find((m) => String(m.id) === String(entry.sourceId));
  return { material: material || null };
}

/* Keep the AI panel's context lines live as the reader moves chapters.
   Cheap: text updates, only when the panel is open. Called from
   renderAiPanel and from setActiveChapter. */
function updateAiContext() {
  const el = $('#ai-context', view);
  if (el) el.textContent = aiContextText();
  const codeEl = $('#ai-code-context', view);
  if (codeEl) {
    // Name the language Code AI will write, so a Java/JS notebook does
    // not look like the Python-only panel it used to be.
    const langName = { python: 'Python', java: 'Java', javascript: 'JavaScript' }[notebookLanguage()];
    const nb = state.activeNotebook
      ? `Notebook: ${notebookDisplayName()}${langName ? ` (${langName})` : ''}. ` : '';
    codeEl.textContent = `${nb}${aiContextText()}`;
  }
  const mdEl = $('#ai-md-context', view);
  if (mdEl) {
    const nb = state.activeNotebook ? `Notebook: ${notebookDisplayName()}. ` : '';
    mdEl.textContent = `${nb}${aiContextText()}`;
  }
  // "Include my notes" only applies when a book chapter is in context
  // (a deck's slides have no note section to include).
  const wrap = $('#ai-include-wrap', view);
  if (wrap) {
    const reading = currentReadingPage();
    wrap.hidden = !activeOutlineChapter()
      || (reading != null && reading.sourceId !== PAGE_ANCHOR_SOURCE_BOOK);
  }
  // The same events that move the context line also record the page as a
  // recent impression for the Page anchor dropdown (onPdfScroll covers
  // book page scrolls within a chapter).
  noteReadingImpression();
}

/* Port of insertMarkdownUnderHeading in src/aiNote.js — the same rule on
   both sides: insert at the end of the section under the ## heading
   matching headingTitle; append a new ## section when it is missing (with
   headingAnchor, e.g. `<!-- p. 31 -->`, under it when given); a
   second insert of the exact same block is a no-op (inserted: false). */
function insertMarkdownUnderHeading(notesText, headingTitle, markdown, headingAnchor = null) {
  const block = String(markdown || '').trim();
  if (!block) return { text: String(notesText ?? ''), inserted: false };
  const lines = String(notesText ?? '').split('\n');
  const headings = headingsFromMarkdown(notesText);
  const hit = matchHeading(headingTitle, headings);
  if (!hit) {
    const base = String(notesText ?? '');
    const sep = base && !base.endsWith('\n') ? '\n' : '';
    const gap = base && !base.endsWith('\n\n') ? '\n' : '';
    const anchorLine = headingAnchor ? `${String(headingAnchor).trim()}\n\n` : '';
    return { text: `${base}${sep}${gap}## ${headingTitle}\n\n${anchorLine}${block}\n`, inserted: true };
  }
  const start = hit.line + 1;
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  const section = lines.slice(start, end).join('\n');
  if (section.includes(block)) return { text: String(notesText ?? ''), inserted: false };
  const before = lines.slice(0, end);
  while (before.length && before[before.length - 1].trim() === '') before.pop();
  const after = lines.slice(end);
  return { text: [...before, '', block, '', ...after].join('\n'), inserted: true };
}

/* Page anchors — verbatim port of src/pageAnchor.js (same format, same
   rules on both sides). A note block anchored to a page of the book PDF or
   a slide of a deck carries `<!-- @page N · source: <id> -->` in notes.md;
   'book' is the main PDF, anything else is a material id. */
const PAGE_ANCHOR_SOURCE_BOOK = 'book';

function formatPageAnchor({ page, sourceId, note = null }) {
  const n = Number(page);
  if (!Number.isInteger(n) || n < 1) throw new Error('page must be a positive integer');
  const src = String(sourceId || PAGE_ANCHOR_SOURCE_BOOK).trim();
  if (!src || /\s/.test(src)) throw new Error('sourceId must be a non-empty token without spaces');
  if (note != null) {
    const f = String(note).trim();
    if (!f || /\s/.test(f) || !f.endsWith('.md')) throw new Error('note must be a .md file name without spaces');
    return `<!-- @page ${n} · source: ${src} · note: ${f} -->`;
  }
  return `<!-- @page ${n} · source: ${src} -->`;
}

function parsePageAnchors(text) {
  const out = [];
  const re = /<!--\s*@page\s+(\d+)\s*·\s*source:\s*([^\s>]+)(?:\s*·\s*note:\s*([^\s>]+))?\s*-->/g;
  for (const m of String(text ?? '').matchAll(re)) {
    out.push({ page: Number(m[1]), sourceId: m[2], note: m[3] ?? null, index: m.index });
  }
  return out;
}

function anchorChipLabel(anchor, material) {
  if (!anchor) return '';
  const pageLabel = (() => {
    if (anchor.sourceId === PAGE_ANCHOR_SOURCE_BOOK) return `p. ${anchor.page}`;
    // With the material in hand the kind decides. Without it, fall back to
    // the seed's naming convention: deck ids are `slides-*`.
    const kind = material ? String(material.kind || '').toLowerCase() : null;
    if (kind === 'slides' || (kind == null && String(anchor.sourceId).startsWith('slides-'))) {
      return `Slide ${anchor.page}`;
    }
    const label = material?.label || anchor.sourceId;
    return `p. ${anchor.page} · ${label}`;
  })();
  if (anchor.note) return `${String(anchor.note).replace(/\.md$/i, '')} · ${pageLabel}`;
  return pageLabel;
}

/* Port of resolveAnchorTarget in src/pageAnchor.js (same rules on both
   sides): where does an anchor jump — the book, a material (deck or extra
   PDF), or nowhere (unknown id / unreadable / not page-addressable). */
function resolveAnchorTarget(sourceId) {
  if (!sourceId || sourceId === PAGE_ANCHOR_SOURCE_BOOK) return { target: 'book' };
  const mat = (state.materials || []).find((m) => String(m.id) === String(sourceId));
  if (!mat || mat.hasFile === false) return { target: 'unknown' };
  const kind = String(mat.kind || '').toLowerCase();
  if (kind !== 'slides' && kind !== 'pdf') return { target: 'unknown' };
  return { target: 'material', id: mat.id, kind };
}

/* Port of pdfMaterials in src/pageAnchor.js: the project's extra PDF
   documents (kind 'pdf') — the ones the PDF tab's picker offers next to
   the book. Decks (kind 'slides') live in the Slides tab instead. */
function pdfMaterialsList() {
  return (state.materials || []).filter((m) => String(m.kind || '').toLowerCase() === 'pdf'
    && m.hasFile !== false);
}

/* Chapter number from a note heading's text: "12. Transformers" -> 12.
   The seeded notes.md numbers its ## headings; an unnumbered heading has
   no number and maps to no deck/lab group. */
function chapterNumberFromHeading(headingText) {
  const m = String(headingText ?? '').match(/^\s*(\d+)\s*[.)]\s/);
  return m ? Number(m[1]) : null;
}

/* The ## headings of notes.md — the chapter list the deck/lab follow
   resolves against. The active note's headings are notes.md's when
   notes.md is open; otherwise parse the cached notes.md text (kept fresh
   by every notes.md write path). Falls back to the active note's headings
   when notes.md has never been loaded (e.g. no notes file yet). */
function notesMdHeadings() {
  if (state.activeTabKind === 'note' && state.activeNoteName === 'notes.md') return state.headings || [];
  if (state.notesMdContent != null) return headingsFromMarkdown(state.notesMdContent);
  return state.headings || [];
}

/* The slide deck for a chapter. Two rules, in order:
   1. By number: the seeded decks are slides-introduction / slides-chapN,
      numbered like the ## headings ("12. Transformers" -> slides-chap12).
      This is the primary rule because deck labels do NOT match chapter
      titles: chap 12's deck is labelled "Image Generation" and chap 13's
      "Transformers and LLMs" (the UDL site's deck titles).
   2. By label, with the same normalized matching as chapterMap.
   Returns the material or null. */
function deckForChapter(chapterTitle) {
  if (!chapterTitle) return null;
  const heading = matchHeading(chapterTitle, notesMdHeadings());
  const n = chapterNumberFromHeading(heading?.text);
  if (n != null) {
    const id = n === 1 ? 'slides-introduction' : `slides-chap${n}`;
    const byId = (state.materials || []).find((m) => m.id === id);
    if (byId) return byId;
  }
  const norm = normalizeHeading(chapterTitle);
  return (state.materials || []).find((m) => normalizeHeading(m.label || m.id) === norm) || null;
}

function downloadBlob(content, fileName, mime = 'text/markdown') {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* The `<!-- p. N -->` anchor for a chapter's `##` heading, from its
   outline start page — the same anchor the seeded master carries. Null
   when there is no chapter (or no page), so the heading is created bare. */
function chapterPageAnchor(chapter) {
  return chapter && chapter.page != null ? `<!-- p. ${chapter.page} -->` : null;
}

/* Insert markdown under a ## heading in any markdown note through the
   existing notes PUT path. A missing note is created (notes.md from the
   project title, like the seed's header; any other note from its own name,
   like the + menu's create). The filing rule is the same everywhere: under
   the chapter's ## heading, created on demand with the page anchor.
   Returns {inserted, headingTitle, noteName}. */
async function insertIntoNote(noteName, headingTitle, markdown, headingAnchor = null) {
  const slug = encodeURIComponent(state.project.slug);
  let current = '';
  let exists = true;
  try {
    const data = await apiGet(`/api/projects/${slug}/notes/${encodeURIComponent(noteName)}`);
    current = typeof data === 'string' ? data : (data.content ?? '');
  } catch (err) {
    if (/note not found/.test(err.message || '')) {
      current = noteName === 'notes.md'
        ? `# ${state.project.title}\n`
        : `# ${noteName.replace(/\.md$/, '')}\n`;
      exists = false;
    } else throw err;
  }
  const { text, inserted } = insertMarkdownUnderHeading(current, headingTitle, markdown, headingAnchor);
  if (!inserted) return { inserted: false, headingTitle, noteName };
  await apiJson(`/api/projects/${slug}/notes/${encodeURIComponent(noteName)}`, 'PUT', { content: text });
  if (noteName === 'notes.md') syncNotesMdCache(text);
  renderLeftPreview();
  if (!exists && !state.notes.some((n) => n.name === noteName)) {
    state.notes.push({ name: noteName, kind: 'md' });
    renderNotebookPane();
  }
  if (state.activeTabKind === 'note' && state.activeNoteName === noteName) {
    state.activeNoteContent = text;
    state.headings = headingsFromMarkdown(text);
    renderChapterPanel();
    const ta = $('#md-editor', view); if (ta) ta.value = text;
  }
  return { inserted: true, headingTitle, noteName };
}

/* The notes.md case of insertIntoNote (+ Note here, cell-export Insert). */
async function insertIntoNotesMd(headingTitle, markdown, headingAnchor = null) {
  return insertIntoNote('notes.md', headingTitle, markdown, headingAnchor);
}

/* ---------------- Ask AI panel ---------------- */

const AI_QUICK_CHIPS = [
  'Summarize this chapter in 5 bullets',
  'Explain the key ideas in my own study-note style',
  'List the key formulas and definitions here',
];

function aiThread() {
  const key = notebookKey();
  if (!state.aiThreads[key]) state.aiThreads[key] = { messages: [] };
  return state.aiThreads[key];
}

/* The AI panel lives in the right column's Ask AI tab. No head row:
   the tab row is gone (the right activity bar is the only tab
   switcher now; its active icon shows which tab is open) and the ✕
   close button lives at the end of the Model row. Body: #ai-panel,
   rendered by renderAiPanel. Visibility is renderRightColumn's job
   — this only builds the content. */
// Trash icon for the per-tab Clear session button in the Model row
// (one button per tab; only the active tab's is shown).
const CLEAR_SESSION_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6.5 7l1 13h9l1-13M10 11v6M14 11v6"/></svg>';
function renderAiColumn() {
  const col = $('#ai-column', view);
  if (!col) return;
  if (col.dataset.built !== '1') {
    col.dataset.built = '1';
    col.innerHTML = `
      <div class="ai-model-row">
        <label>Model <select id="ai-model" aria-label="AI model"></select></label>
        ${popoutButtonHtml('ai')}
        <button type="button" id="ai-clear" class="ai-clear-icon" title="Clear session">${CLEAR_SESSION_ICON}</button>
        <button type="button" id="ai-code-clear" class="ai-clear-icon" title="Clear session">${CLEAR_SESSION_ICON}</button>
        <button type="button" id="ai-md-clear" class="ai-clear-icon" title="Clear session">${CLEAR_SESSION_ICON}</button>
        <button type="button" id="ai-close" title="Close the AI panel (back to Notetaking)">✕</button>
      </div>
      <div class="ai-column-body" id="ai-panel"></div>`;
    $('#ai-close', col).addEventListener('click', () => toggleAiPanel());
    $('#ai-model', col).addEventListener('change', (e) => {
      state.aiModel = e.target.value || '';
      try { window.localStorage.setItem(AI_MODEL_KEY, state.aiModel); } catch { /* ignore */ }
    });
    $('#ai-clear', col).addEventListener('click', () => {
      aiThread().messages = [];
      renderAiThread();
    });
    $('#ai-code-clear', col).addEventListener('click', () => {
      aiCodeThread().messages = [];
      renderAiCodeThread();
    });
    $('#ai-md-clear', col).addEventListener('click', () => {
      aiMdThread().messages = [];
      renderAiMdThread();
    });
    loadAiModels();
  }
  // Only the active tab's Clear icon shows in the Model row.
  for (const [tab, sel] of Object.entries({ note: '#ai-clear', code: '#ai-code-clear', markdown: '#ai-md-clear' })) {
    const btn = $(sel, col);
    if (btn) btn.hidden = state.aiTab !== tab;
  }
  renderAiPanel();
  syncFloatChrome('ai');
}

/* The model picker (AV AiAssistant style): the server lists the models
   the configured key can use (GET /api/llm/models, configured model
   first); the choice is remembered in localStorage and sent with every
   ai-note / ai-code request. Fetched once per page load. */
async function loadAiModels() {
  if (state.aiModelsLoaded) { syncAiModelSelect(); return; }
  state.aiModelsLoaded = true;
  try {
    const data = await apiGet('/api/llm/models');
    state.aiModels = Array.isArray(data?.models) ? data.models.map((m) => String(m.name || m)) : [];
    // `configured` is a boolean on this endpoint; the configured model's
    // name is `model`. (A boolean `true` once landed in the list as a
    // bogus option — do not read the name from `configured`.)
    if (data?.model && !state.aiModels.includes(data.model)) {
      state.aiModels.unshift(data.model);
    }
  } catch {
    state.aiModels = [];
  }
  syncAiModelSelect();
}

function syncAiModelSelect() {
  const sel = $('#ai-model', view);
  if (!sel) return;
  const models = state.aiModels.length ? state.aiModels : (state.aiModel ? [state.aiModel] : []);
  const current = state.aiModel || models[0] || '';
  sel.innerHTML = models.map((m) => (
    `<option value="${esc(m)}"${m === current ? ' selected' : ''}>${esc(String(m).replace(/^models\//, ''))}</option>`
  )).join('');
  if (!models.length) {
    sel.innerHTML = '<option value="">No model configured</option>';
    sel.disabled = true;
  } else {
    sel.disabled = false;
  }
}

function renderAiPanel() {
  const panel = $('#ai-panel', view);
  if (!panel) return;
  if (!state.panels.right) { panel.innerHTML = ''; panel.dataset.key = ''; return; }
  const key = `${state.aiTab}:${notebookKey()}`;
  if (panel.dataset.key !== key) {
    panel.dataset.key = key;
    if (state.aiTab === 'code') {
      panel.innerHTML = `
        <p class="ai-context" id="ai-code-context"></p>
        <div class="ai-thread" id="ai-code-thread"></div>
        <div class="ai-input-row">
          <input type="text" id="ai-code-prompt" placeholder="What should the code do? e.g. plot the attention weights" autocomplete="off">
          <button type="button" class="primary" id="ai-code-send">Send</button>
        </div>
        <div class="ai-status" id="ai-code-status"></div>`;
      $('#ai-code-send', panel).addEventListener('click', askAiCode);
      $('#ai-code-prompt', panel).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); askAiCode(); }
      });
      renderAiCodeThread();
    } else if (state.aiTab === 'markdown') {
      panel.innerHTML = `
        <p class="ai-context" id="ai-md-context"></p>
        <div class="ai-thread" id="ai-md-thread"></div>
        <div class="ai-input-row">
          <input type="text" id="ai-md-prompt" placeholder="What should the note say? e.g. explain what xenc is in 3 bullets" autocomplete="off">
          <button type="button" class="primary" id="ai-md-send">Send</button>
        </div>
        <div class="ai-status" id="ai-md-status"></div>`;
      $('#ai-md-send', panel).addEventListener('click', askAiMd);
      $('#ai-md-prompt', panel).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); askAiMd(); }
      });
      renderAiMdThread();
    } else {
      panel.innerHTML = `
        <p class="ai-context" id="ai-context"></p>
        <label class="ai-include" id="ai-include-wrap">
          <input type="checkbox" id="ai-include-note"> Include my notes for this chapter
        </label>
        <div class="ai-thread" id="ai-thread"></div>
        <div class="ai-chips" id="ai-chips"></div>
        <div class="ai-input-row">
          <input type="text" id="ai-prompt" placeholder="What should the AI write? e.g. summarize this chapter in 5 bullets" autocomplete="off">
          <button type="button" class="primary" id="ai-send">Send</button>
        </div>
        <div class="ai-status" id="ai-status"></div>`;
      const chipsEl = $('#ai-chips', panel);
      AI_QUICK_CHIPS.forEach((chip) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ai-chip';
        b.textContent = chip;
        b.addEventListener('click', () => { $('#ai-prompt', panel).value = chip; askAi(); });
        chipsEl.appendChild(b);
      });
      $('#ai-send', panel).addEventListener('click', askAi);
      $('#ai-prompt', panel).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); askAi(); }
      });
      renderAiThread();
    }
  }
  updateAiContext();
}

/* The current notebook's language (kernelspec / language_info; 'python'
   when undeclared — the seeded labs all declare it). */
function notebookLanguage() {
  const md = state.activeNotebook?.metadata || {};
  return String(md.kernelspec?.language || md.language_info?.name || 'python').toLowerCase();
}

/* The language Code AI will write for the open notebook, or null when
   the notebook's language is not one it supports (should not happen
   with the app's own notebook kinds — a notebook whose metadata names
   something else entirely). */
function aiCodeLanguage() {
  if (!state.activeNotebook) return null;
  const lang = notebookLanguage();
  return RUNNABLE_LANGS.includes(lang) ? lang : null;
}

/* The current notebook's project-relative path, as the ai-code request
   carries it: labs live under notes/labs/<Chapter>/, section notebooks
   under notes/sections/<section-id>/ (or notes/labs/ for the Labs
   section's entries), note notebooks under notes/. */
function notebookPath() {
  if (state.activeTabKind === 'lab' && state.activeLab) {
    return `notes/labs/${state.activeLab.chapter}/${state.activeLab.name}`;
  }
  if (state.activeTabKind === 'section' && state.activeSection) {
    return state.activeSection.path
      || `notes/sections/${state.activeSection.sectionId}/${state.activeSection.name}`;
  }
  return `notes/${state.activeNoteName}`;
}

function aiCodeThread() {
  const key = notebookKey();
  if (!state.aiCodeThreads[key]) state.aiCodeThreads[key] = { messages: [], target: null };
  const thread = state.aiCodeThreads[key];
  if (!('target' in thread)) thread.target = null;
  return thread;
}

/* Resolve an Apply target to its live cell: by object identity first (the
   cell object survives adds/deletes above it, which shift indexes), by
   stored index second. Returns null when the cell is gone. Identity only
   finds the cell — the fingerprint check in Apply still guards the
   content, so an edited cell is never clobbered. */
function resolveAiTargetCell(target) {
  if (!target) return null;
  const cells = state.activeNotebook?.cells || [];
  if (target.cell && cells.includes(target.cell)) return target.cell;
  return Number.isInteger(target.index) ? cells[target.index] ?? null : null;
}

/* Pin a code cell as the Code AI context + Apply target: the ✨ AI button
   beside the cell. The panel opens on the Code AI tab with the cell shown
   as the target; Apply replaces this cell in place. Clearing the target
   returns to the unpinned flow (Apply appends a new cell at the end). */
function pinAiCodeTarget(idx) {
  const cell = state.activeNotebook?.cells?.[idx];
  if (!cell || cell.cell_type !== 'code') return;
  aiCodeThread().target = {
    index: idx,
    label: targetCellLabel(cell),
    fingerprint: targetCellFingerprint(cell),
    cell, // identity for Apply — see resolveAiTargetCell
  };
  state.aiTab = 'code';
  if (!state.panels.right || state.rightTab !== 'ai') toggleAiPanel();
  renderAiColumn();
  // renderAiPanel skips the thread when the tab did not change, so without
  // this the target chip would keep showing the previous cell.
  renderAiCodeThread();
  markAiTargetCell();
  const input = $('#ai-code-prompt', view);
  if (input) input.focus();
}

function clearAiCodeTarget() {
  aiCodeThread().target = null;
  renderAiCodeThread();
  markAiTargetCell();
}

/* Outline the pinned target cell in the notebook body (the card, not the
   rail button — the outline is what the eye finds when scrolling). Code
   AI and Markdown AI have separate targets (a cell is one kind or the
   other), so either one highlights its cell. */
function markAiTargetCell() {
  const codeTarget = aiCodeThread().target;
  const mdTarget = aiMdThread().target;
  $$('#nb-cells .nb-cell').forEach((el) => {
    const i = Number(el.dataset.nbIndex);
    el.classList.toggle('nb-cell-ai-target',
      (!!codeTarget && codeTarget.index === i) || (!!mdTarget && mdTarget.index === i));
  });
  $$('#nb-cells .rail-btn-ai').forEach((btn) => {
    const i = Number(btn.dataset.cellAi ?? btn.dataset.cellAiMd);
    btn.classList.toggle('active',
      (!!codeTarget && codeTarget.index === i) || (!!mdTarget && mdTarget.index === i));
  });
}

function renderAiCodeThread() {
  const thread = $('#ai-code-thread', view);
  if (!thread) return;
  const { messages, target } = aiCodeThread();
  thread.innerHTML = '';
  // Pinned target chip — shown even before the first question, so the
  // panel always says which cell Apply will replace. Label-only.
  if (target) {
    const chip = document.createElement('div');
    chip.className = 'ai-target-chip';
    const label = document.createElement('span');
    label.textContent = `Target: ${target.label}`;
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = '✕';
    clear.title = 'Clear target';
    clear.addEventListener('click', () => clearAiCodeTarget());
    chip.append(label, clear);
    thread.appendChild(chip);
  }
  // Empty thread stays empty: the input + chips are self-evident, and
  // asking with no supported notebook open reports it as a status message.
  if (!messages.length) {
    return;
  }
  messages.forEach((msg, i) => {
    const el = document.createElement('div');
    el.className = `ai-msg ai-msg-${msg.role}`;
    if (msg.role === 'user') {
      el.textContent = msg.content;
    } else {
      const body = document.createElement('div');
      body.className = 'ai-msg-body';
      const pre = document.createElement('pre');
      pre.className = 'ai-code-proposal';
      const code = document.createElement('code');
      code.textContent = msg.code || '';
      pre.appendChild(code);
      body.appendChild(pre);
      if (msg.explanation) {
        const exp = document.createElement('p');
        exp.className = 'ai-code-explanation';
        exp.textContent = msg.explanation;
        body.appendChild(exp);
      }
      // Extra examples (a "show me examples" question): read-only blocks
      // after the explanation — only the first block is the applied code.
      if ((msg.examples || []).length) {
        const label = document.createElement('p');
        label.className = 'ai-code-explanation';
        label.textContent = 'More examples:';
        body.appendChild(label);
        msg.examples.forEach((ex) => {
          const exPre = document.createElement('pre');
          exPre.className = 'ai-code-proposal';
          const exCode = document.createElement('code');
          exCode.textContent = ex;
          exPre.appendChild(exCode);
          body.appendChild(exPre);
        });
      }
      const actions = document.createElement('div');
      actions.className = 'ai-msg-actions';
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'primary';
      applyBtn.textContent = msg.applied ? 'Applied ✓' : 'Apply';
      applyBtn.disabled = !!msg.applied;
      applyBtn.addEventListener('click', () => applyAiCode(i));
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(msg.code || '');
          copyBtn.textContent = 'Copied ✓';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
        } catch { copyBtn.textContent = 'Copy failed'; }
      });
      actions.append(applyBtn, copyBtn);
      el.append(body, actions);
    }
    thread.appendChild(el);
  });
  thread.scrollTop = thread.scrollHeight;
}

const AI_PROMPT_MAX_CHARS = 2000;
const AI_NOT_CONFIGURED_MSG = 'AI is not configured — set LLM_API_KEY and LLM_MODEL in server/.env, then restart the server.';

/* Over-long prompt escape hatches, shared by the three AI tabs. When the
   prompt exceeds AI_PROMPT_MAX_CHARS the status area shows the error
   plus two buttons instead of a bare refusal:
   - Clear session: empties this tab's thread (the input text stays, so
     the user can trim and resend).
   - Compact & send: POSTs the prompt to /ai-compact, replaces the input
     with the compacted text, then re-enters the tab's ask flow
     (`resend`). A still-too-long compaction re-shows the error +
     buttons; an unconfigured LLM shows the config error. */
function showOverlongPromptActions({ statusEl, input, prompt, clearThread, resend }) {
  statusEl.classList.add('error');
  statusEl.textContent = 'Keep the request under 2000 characters.';
  const row = document.createElement('div');
  row.className = 'ai-overlong-actions';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.textContent = 'Clear session';
  clearBtn.addEventListener('click', () => {
    clearThread();
    statusEl.textContent = '';
    statusEl.classList.remove('error');
  });
  const compactBtn = document.createElement('button');
  compactBtn.type = 'button';
  compactBtn.className = 'primary';
  compactBtn.textContent = 'Compact & send';
  compactBtn.addEventListener('click', async () => {
    clearBtn.disabled = true;
    compactBtn.disabled = true;
    compactBtn.textContent = 'Compacting…';
    try {
      const res = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/ai-compact`, 'POST', {
        text: prompt,
        model: state.aiModel || undefined,
      });
      const compacted = String(res.text || '').trim();
      if (!compacted) {
        statusEl.textContent = 'Compaction came back empty — trim the request and send again.';
        statusEl.classList.add('error');
        return;
      }
      input.value = compacted;
      statusEl.textContent = '';
      statusEl.classList.remove('error');
      await resend();
    } catch (err) {
      statusEl.textContent = /LLM not configured/i.test(err.message || '')
        ? AI_NOT_CONFIGURED_MSG
        : err.message;
      statusEl.classList.add('error');
    }
  });
  row.append(clearBtn, compactBtn);
  statusEl.append(row);
}

async function askAiCode() {
  const panel = $('#ai-panel', view);
  if (!panel || !state.panels.right || state.aiTab !== 'code') return;
  const input = $('#ai-code-prompt', panel);
  const statusEl = $('#ai-code-status', panel);
  const sendBtn = $('#ai-code-send', panel);
  const prompt = (input.value || '').trim();
  statusEl.classList.remove('error');
  if (!prompt) { statusEl.textContent = 'Type what you want the code to do.'; return; }
  if (prompt.length > AI_PROMPT_MAX_CHARS) {
    showOverlongPromptActions({
      statusEl, input, prompt,
      clearThread: () => { aiCodeThread().messages = []; renderAiCodeThread(); },
      resend: askAiCode,
    });
    return;
  }
  if (!state.activeNotebook) {
    statusEl.textContent = 'Open a notebook first — Code AI writes code for the current notebook.';
    statusEl.classList.add('error');
    return;
  }
  const lang = aiCodeLanguage();
  if (!lang) {
    statusEl.textContent = 'Code AI supports Python, Java and JavaScript notebooks.';
    statusEl.classList.add('error');
    return;
  }
  const thread = aiCodeThread();
  const history = thread.messages.slice(-6).map((m) => ({
    role: m.role,
    content: m.role === 'assistant' ? (m.code || '') : m.content,
  }));
  // The WHOLE notebook as context (code + markdown cells, in order),
  // with the pinned cell marked TARGET — capped at 32k chars (the server
  // caps too), so the model writes code that fits the notebook it is in.
  const { parts: cells } = formatNotebookCellsForCodeAi(
    state.activeNotebook.cells || [],
    thread.target ? thread.target.index : null,
    AI_CODE_CONTEXT_CHARS,
  );
  const reading = currentReadingPage();
  thread.messages.push({ role: 'user', content: prompt });
  input.value = '';
  sendBtn.disabled = true;
  statusEl.textContent = 'Asking the AI…';
  renderAiCodeThread();
  // Snapshot the pin NOW: the reply may land after the user has moved the
  // pin to another cell, and the proposal belongs to the cell asked about.
  const askedTarget = thread.target ? { ...thread.target } : null;
  try {
    const res = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/ai-code`, 'POST', {
      chapter: activeChapterTitle(),
      prompt,
      notebook: notebookPath(),
      language: lang,
      source: reading && reading.sourceId !== PAGE_ANCHOR_SOURCE_BOOK ? reading.sourceId : null,
      page: reading ? reading.page : null,
      cells,
      targetCell: thread.target ? thread.target.index : null,
      history,
      model: state.aiModel || undefined,
    });
    thread.messages.push({
      role: 'assistant', content: '', code: res.code || '', explanation: res.explanation || '',
      examples: Array.isArray(res.examples) ? res.examples : [],
      applied: false, target: askedTarget,
    });
    statusEl.textContent = res.chapter?.title ? `Drafted from “${res.chapter.title}”.` : 'Drafted.';
  } catch (err) {
    statusEl.textContent = /LLM not configured/i.test(err.message || '')
      ? 'AI is not configured — set LLM_API_KEY and LLM_MODEL in server/.env, then restart the server.'
      : err.message;
    statusEl.classList.add('error');
  } finally {
    sendBtn.disabled = false;
    renderAiCodeThread();
  }
}

async function applyAiCode(i) {
  const thread = aiCodeThread();
  const msg = thread.messages[i];
  if (!msg || msg.role !== 'assistant' || msg.applied) return;
  if (!state.activeNotebook || !aiCodeLanguage()) {
    const statusEl = $('#ai-code-status', view);
    if (statusEl) {
      statusEl.textContent = 'The notebook changed — Code AI supports Python, Java and JavaScript notebooks.';
      statusEl.classList.add('error');
    }
    return;
  }
  // Pinned target: replace that cell in place — but only when the cell
  // still holds what was pinned (same first line). Its old outputs belong
  // to the old source, so they are cleared with it; the stale error a cell
  // showed before the fix must not survive under the new code. Other cells
  // are untouched. notes.md is untouched — this writes the notebook only.
  commitAllNbEdits(); // open typing sessions commit before the Apply entry
  const target = msg.target;
  const targetCell = resolveAiTargetCell(target);
  const statusEl = $('#ai-code-status', view);
  if (targetCell && targetCell.cell_type === 'code'
    && targetCellFingerprint(targetCell) === target.fingerprint) {
    // Snapshot the cell (and the pin) first — Apply is reversible via
    // the notebook toolbar's Undo button.
    pushUndoEntry(nbUndoStack(), replaceUndoEntry({
      msgIndex: i, cell: targetCell,
      prevSource: nbCellSource(targetCell),
      prevOutputs: targetCell.outputs,
      prevExecutionCount: targetCell.execution_count,
      prevTarget: target ? { ...target } : null,
    }));
    setNbCellSource(targetCell, msg.code);
    targetCell.outputs = [];
    targetCell.execution_count = null;
    await saveNotebook();
    msg.applied = true;
    // Keep the pin on the same cell so the user can iterate on it: its
    // fingerprint/label now describe the new source.
    thread.target = {
      index: state.activeNotebook.cells.indexOf(targetCell),
      label: targetCellLabel(targetCell),
      fingerprint: targetCellFingerprint(targetCell),
      cell: targetCell,
    };
    renderAiCodeThread();
    renderNotebookBody();
    const el = $(`#nb-cells .nb-cell[data-nb-index="${thread.target.index}"]`, view);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (statusEl) statusEl.textContent = 'Replaced the target cell in place.';
    return;
  }
  // No pin, or the pinned cell moved/changed since the question: append a
  // new code cell at the end of the notebook (never edits an existing cell).
  const newCell = {
    cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: msg.code,
  };
  state.activeNotebook.cells.push(newCell);
  pushUndoEntry(nbUndoStack(), appendUndoEntry({ msgIndex: i, cell: newCell }));
  await saveNotebook();
  msg.applied = true;
  renderAiCodeThread();
  renderNotebookBody();
  const body = $('#notebook-body', view);
  const cellEls = body ? $$('.nb-cell', body) : [];
  const last = cellEls[cellEls.length - 1];
  if (last) last.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (statusEl) {
    statusEl.textContent = target
      ? 'Target cell changed — added as a new code cell at the end of the notebook.'
      : 'Added as a new code cell at the end of the notebook.';
  }
}

/* ---- Markdown AI (third tab): drafts markdown text for a notebook
   markdown cell. Same proposal-only rule as Code AI — nothing is written
   until Apply, and it writes the notebook only, never notes.md. ---- */

function aiMdThread() {
  const key = notebookKey();
  if (!state.aiMdThreads[key]) state.aiMdThreads[key] = { messages: [], target: null };
  const thread = state.aiMdThreads[key];
  if (!('target' in thread)) thread.target = null;
  return thread;
}

/* Pin a markdown cell as the Markdown AI context + Apply target: the ✨ AI
   button beside the cell. The panel opens on the Markdown AI tab with the
   cell shown as the target; Apply replaces this cell in place. Clearing
   the target returns to the unpinned flow (Apply appends a new markdown
   cell at the end). */
function pinAiMdTarget(idx) {
  const cell = state.activeNotebook?.cells?.[idx];
  if (!cell || cell.cell_type !== 'markdown') return;
  aiMdThread().target = {
    index: idx,
    label: targetCellLabel(cell),
    fingerprint: targetCellFingerprint(cell),
    cell, // identity for Apply — see resolveAiTargetCell
  };
  state.aiTab = 'markdown';
  if (!state.panels.right || state.rightTab !== 'ai') toggleAiPanel();
  renderAiColumn();
  // renderAiPanel skips the thread when the tab did not change, so without
  // this the target chip would keep showing the previous cell.
  renderAiMdThread();
  markAiTargetCell();
  const input = $('#ai-md-prompt', view);
  if (input) input.focus();
}

function clearAiMdTarget() {
  aiMdThread().target = null;
  renderAiMdThread();
  markAiTargetCell();
}

function renderAiMdThread() {
  const thread = $('#ai-md-thread', view);
  if (!thread) return;
  const { messages, target } = aiMdThread();
  thread.innerHTML = '';
  // Pinned target chip — shown even before the first question, so the
  // panel always says which cell Apply will replace. Label-only.
  if (target) {
    const chip = document.createElement('div');
    chip.className = 'ai-target-chip';
    const label = document.createElement('span');
    label.textContent = `Target: ${target.label}`;
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = '✕';
    clear.title = 'Clear target';
    clear.addEventListener('click', () => clearAiMdTarget());
    chip.append(label, clear);
    thread.appendChild(chip);
  }
  if (!messages.length) {
    return;
  }
  messages.forEach((msg, i) => {
    const el = document.createElement('div');
    el.className = `ai-msg ai-msg-${msg.role}`;
    if (msg.role === 'user') {
      el.textContent = msg.content;
    } else {
      const body = document.createElement('div');
      body.className = 'ai-msg-body';
      const preview = document.createElement('div');
      preview.className = 'ai-md-proposal';
      renderMdPreview(preview, msg.markdown || '');
      body.appendChild(preview);
      const actions = document.createElement('div');
      actions.className = 'ai-msg-actions';
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'primary';
      applyBtn.textContent = msg.applied ? 'Applied ✓' : 'Apply';
      applyBtn.disabled = !!msg.applied;
      applyBtn.addEventListener('click', () => applyAiMd(i));
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(msg.markdown || '');
          copyBtn.textContent = 'Copied ✓';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
        } catch { copyBtn.textContent = 'Copy failed'; }
      });
      actions.append(applyBtn, copyBtn);
      el.append(body, actions);
    }
    thread.appendChild(el);
  });
  thread.scrollTop = thread.scrollHeight;
}

async function askAiMd() {
  const panel = $('#ai-panel', view);
  if (!panel || !state.panels.right || state.aiTab !== 'markdown') return;
  const input = $('#ai-md-prompt', panel);
  const statusEl = $('#ai-md-status', panel);
  const sendBtn = $('#ai-md-send', panel);
  const prompt = (input.value || '').trim();
  statusEl.classList.remove('error');
  if (!prompt) { statusEl.textContent = 'Type what the note should say.'; return; }
  if (prompt.length > AI_PROMPT_MAX_CHARS) {
    showOverlongPromptActions({
      statusEl, input, prompt,
      clearThread: () => { aiMdThread().messages = []; renderAiMdThread(); },
      resend: askAiMd,
    });
    return;
  }
  if (!state.activeNotebook) {
    statusEl.textContent = 'Open a notebook first — Markdown AI drafts notes for the current notebook.';
    statusEl.classList.add('error');
    return;
  }
  const thread = aiMdThread();
  const history = thread.messages.slice(-6).map((m) => ({
    role: m.role,
    content: m.role === 'assistant' ? (m.markdown || '') : m.content,
  }));
  // The WHOLE notebook as context (code + markdown cells, in order, with
  // truncated cell outputs), with the pinned cell marked TARGET — capped
  // at 32k chars (the server caps too), so the note describes what is
  // actually in the notebook.
  const { parts: cells } = formatNotebookCellsForCodeAi(
    state.activeNotebook.cells || [],
    thread.target ? thread.target.index : null,
    AI_CODE_CONTEXT_CHARS,
  );
  const reading = currentReadingPage();
  thread.messages.push({ role: 'user', content: prompt });
  input.value = '';
  sendBtn.disabled = true;
  statusEl.textContent = 'Asking the AI…';
  renderAiMdThread();
  // Snapshot the pin NOW: the reply may land after the user has moved the
  // pin to another cell, and the proposal belongs to the cell asked about.
  const askedTarget = thread.target ? { ...thread.target } : null;
  try {
    const res = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/ai-markdown`, 'POST', {
      chapter: activeChapterTitle(),
      prompt,
      notebook: notebookPath(),
      source: reading && reading.sourceId !== PAGE_ANCHOR_SOURCE_BOOK ? reading.sourceId : null,
      page: reading ? reading.page : null,
      cells,
      targetCell: thread.target ? thread.target.index : null,
      history,
      model: state.aiModel || undefined,
    });
    thread.messages.push({
      role: 'assistant', content: '', markdown: res.markdown || '',
      applied: false, target: askedTarget,
    });
    statusEl.textContent = res.chapter?.title ? `Drafted from “${res.chapter.title}”.` : 'Drafted.';
  } catch (err) {
    statusEl.textContent = /LLM not configured/i.test(err.message || '')
      ? 'AI is not configured — set LLM_API_KEY and LLM_MODEL in server/.env, then restart the server.'
      : err.message;
    statusEl.classList.add('error');
  } finally {
    sendBtn.disabled = false;
    renderAiMdThread();
  }
}

async function applyAiMd(i) {
  const thread = aiMdThread();
  const msg = thread.messages[i];
  if (!msg || msg.role !== 'assistant' || msg.applied) return;
  if (!state.activeNotebook) {
    const statusEl = $('#ai-md-status', view);
    if (statusEl) {
      statusEl.textContent = 'The notebook changed — open a notebook first.';
      statusEl.classList.add('error');
    }
    return;
  }
  // Pinned target: replace that markdown cell in place — but only when
  // the cell still holds what was pinned (same first line). Other cells
  // are untouched. notes.md is untouched — this writes the notebook only.
  commitAllNbEdits(); // open typing sessions commit before the Apply entry
  const target = msg.target;
  const targetCell = resolveAiTargetCell(target);
  const statusEl = $('#ai-md-status', view);
  if (targetCell && targetCell.cell_type === 'markdown'
    && targetCellFingerprint(targetCell) === target.fingerprint) {
    // Snapshot the cell (and the pin) first — Apply is reversible via
    // the notebook toolbar's Undo button.
    pushUndoEntry(nbUndoStack(), replaceUndoEntry({
      msgIndex: i, cell: targetCell,
      prevSource: nbCellSource(targetCell),
      prevOutputs: targetCell.outputs,
      prevExecutionCount: targetCell.execution_count,
      prevTarget: target ? { ...target } : null,
      thread: 'md',
    }));
    setNbCellSource(targetCell, msg.markdown);
    await saveNotebook();
    msg.applied = true;
    // Keep the pin on the same cell so the user can iterate on it: its
    // fingerprint/label now describe the new source.
    thread.target = {
      index: state.activeNotebook.cells.indexOf(targetCell),
      label: targetCellLabel(targetCell),
      fingerprint: targetCellFingerprint(targetCell),
      cell: targetCell,
    };
    renderAiMdThread();
    renderNotebookBody();
    const el = $(`#nb-cells .nb-cell[data-nb-index="${thread.target.index}"]`, view);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (statusEl) statusEl.textContent = 'Replaced the target markdown cell in place.';
    return;
  }
  // No pin, or the pinned cell moved/changed since the question: append a
  // new markdown cell at the end of the notebook (never edits an existing cell).
  const newCell = {
    cell_type: 'markdown', metadata: {}, source: msg.markdown,
  };
  state.activeNotebook.cells.push(newCell);
  pushUndoEntry(nbUndoStack(), appendUndoEntry({ msgIndex: i, cell: newCell, thread: 'md' }));
  await saveNotebook();
  msg.applied = true;
  renderAiMdThread();
  renderNotebookBody();
  const body = $('#notebook-body', view);
  const cellEls = body ? $$('.nb-cell', body) : [];
  const last = cellEls[cellEls.length - 1];
  if (last) last.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (statusEl) {
    statusEl.textContent = target
      ? 'Target cell changed — added as a new markdown cell at the end of the notebook.'
      : 'Added as a new markdown cell at the end of the notebook.';
  }
}

/* This notebook's undo stack (LIFO, cap 20, in-memory): one stack per
   open .ipynb notebook, keyed like the ai-code threads. Runs never push
   entries — only edits, adds, deletes and Code AI Applies do. */
function nbUndoStack() {
  const key = notebookKey();
  if (!state.nbUndoStacks[key]) state.nbUndoStacks[key] = [];
  return state.nbUndoStacks[key];
}

/* The toolbar Undo button follows the stack: enabled only while this
   notebook has something to undo — including an uncommitted typing
   session (clicking it commits the session first, then undoes it). */
function syncNbUndoButton() {
  const btn = $('#nb-undo', view);
  if (btn) btn.disabled = !(nbUndoStack().length || nbEditBaselines.hasUncommittedChange());
}

/* Typing coalescing baselines (see nbUndo.js): one undo step per edit
   session, never per keystroke. The WeakMap keeps baselines off the cell
   objects, so they can never leak into the saved .ipynb file. */
const nbEditBaselines = createEditBaselines();

/* Commit a finished typing session: if the cell's source moved since the
   session started, one undo step for the whole session. Called on blur
   (code cells) / Done (markdown cells). */
function commitNbEdit(cell) {
  const prevSource = nbEditBaselines.commit(cell, nbCellSource(cell));
  if (prevSource !== null) {
    pushUndoEntry(nbUndoStack(), editUndoEntry({ cell, prevSource }));
    syncNbUndoButton();
  }
}

/* Commit every open typing session onto the stack, in the order they
   began. Mutation entry points (Apply, add, delete, Undo itself) call
   this BEFORE pushing their own entry: a re-render blurs the focused
   editor, and that blur's commit would otherwise land on top of the
   mutation's entry and break LIFO order. A real mouse click already
   blurred first (so this finds nothing); a programmatic trigger needs it. */
function commitAllNbEdits() {
  for (const { cell, prevSource } of nbEditBaselines.commitAll()) {
    pushUndoEntry(nbUndoStack(), editUndoEntry({ cell, prevSource }));
  }
  syncNbUndoButton();
}

/* Undo the most recent notebook change (LIFO): a typing session restores
   the cell's pre-session source; an add removes the cell; a delete puts
   it back; a pinned Code AI Apply restores the cell's previous source,
   outputs and execution_count (and the pin as it was, when the pin still
   points at that cell); an appended Apply removes the added cell. An
   undone Apply returns its proposal card to its pre-Apply state.
   Session-only — the stack lives in memory and clears on reload. */
async function undoNotebook() {
  commitAllNbEdits(); // a focused editor's session commits first, then undoes
  const stack = nbUndoStack();
  const entry = popUndoEntry(stack);
  if (!entry) {
    const statusEl = $('#nb-runall-status', view);
    if (statusEl) statusEl.textContent = 'Nothing to undo.';
    return;
  }
  const cells = state.activeNotebook.cells;
  if (entry.kind === 'edit') {
    if (cells.includes(entry.cell)) setNbCellSource(entry.cell, entry.prevSource);
  } else if (entry.kind === 'add' || entry.kind === 'append') {
    const idx = cells.indexOf(entry.cell);
    if (idx >= 0) {
      cells.splice(idx, 1);
      state.exportSelection = new Set(); // indexes shift — drop the selection
    }
  } else if (entry.kind === 'delete') {
    cells.splice(Math.min(entry.index, cells.length), 0, entry.cell);
    state.exportSelection = new Set();
  } else if (entry.kind === 'replace') {
    if (cells.includes(entry.cell)) {
      setNbCellSource(entry.cell, entry.prevSource);
      // Outputs / execution_count belong to code cells only — a markdown
      // cell must not gain those keys in the saved .ipynb.
      if (entry.cell.cell_type === 'code') {
        entry.cell.outputs = entry.prevOutputs;
        entry.cell.execution_count = entry.prevExecutionCount;
      }
      // The pin describes the new source after Apply; put it back to the
      // restored one — unless the user re-pinned or cleared it since.
      // The pin lives on the thread that made the Apply (code or markdown).
      const thread = entry.thread === 'md' ? aiMdThread() : aiCodeThread();
      const curIdx = cells.indexOf(entry.cell);
      if (entry.prevTarget && thread.target && thread.target.index === curIdx) {
        thread.target = { ...entry.prevTarget, index: curIdx };
      }
    }
  }
  // An undone Apply returns its proposal card to its pre-Apply state.
  if (entry.msgIndex !== undefined && entry.msgIndex !== null) {
    const thread = entry.thread === 'md' ? aiMdThread() : aiCodeThread();
    const msg = thread.messages[entry.msgIndex];
    if (msg) msg.applied = false;
    if (entry.thread === 'md') renderAiMdThread(); else renderAiCodeThread();
  }
  await saveNotebook();
  renderNotebookBody();
  syncNbUndoButton();
  // Re-query: the render rebuilt the toolbar, so the element captured
  // at the top of this function is detached now.
  const statusEl = $('#nb-runall-status', view);
  if (statusEl) {
    statusEl.textContent = entry.kind === 'replace' || entry.kind === 'append'
      ? 'Undid the last Apply.' : 'Undid the last change.';
  }
}

function renderAiThread() {
  const thread = $('#ai-thread', view);
  if (!thread) return;
  const { messages } = aiThread();
  // Empty thread stays empty: the input + chips are self-evident.
  if (!messages.length) {
    thread.innerHTML = '';
    return;
  }
  thread.innerHTML = '';
  messages.forEach((msg, i) => {
    const el = document.createElement('div');
    el.className = `ai-msg ai-msg-${msg.role}`;
    if (msg.role === 'user') {
      el.textContent = msg.content;
    } else {
      const body = document.createElement('div');
      body.className = 'ai-msg-body';
      body.innerHTML = window.marked ? window.marked.parse(msg.markdown || '') : esc(msg.markdown || '');
      const actions = document.createElement('div');
      actions.className = 'ai-msg-actions';
      // Destination picker: which EDITABLE markdown note Apply writes
      // to — notes.md is never offered (it is the read-only master
      // directory, preview only). Default is the note open in the right
      // pane, else the first editable note; shown only when there is
      // more than one editable note, so a single-note project has no
      // extra friction. The choice lives on the message, so each
      // proposal can go to a different note. With no editable note,
      // Apply is disabled with a hint instead of filing into notes.md.
      const dests = editableMdNotes();
      const defaultDest = defaultAiApplyDest();
      const dest = (msg.destNote && dests.some((n) => n.name === msg.destNote))
        ? msg.destNote : (defaultDest ? defaultDest.name : null);
      if (dests.length > 1) {
        const destSel = document.createElement('select');
        destSel.className = 'ai-apply-dest';
        destSel.setAttribute('aria-label', 'Note to apply to');
        destSel.title = 'Apply to this note';
        destSel.innerHTML = dests.map((n) => (
          `<option value="${esc(n.name)}"${n.name === dest ? ' selected' : ''}>${esc(n.name)}</option>`
        )).join('');
        destSel.addEventListener('change', () => { msg.destNote = destSel.value; });
        actions.append(destSel);
      }
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'primary';
      applyBtn.textContent = msg.applied ? 'Applied ✓' : 'Apply';
      applyBtn.disabled = !!msg.applied || !dest;
      if (!dest) applyBtn.title = 'No editable note — create one first';
      applyBtn.addEventListener('click', () => applyAiNote(i));
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(msg.markdown || '');
          copyBtn.textContent = 'Copied ✓';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
        } catch { copyBtn.textContent = 'Copy failed'; }
      });
      actions.append(applyBtn, copyBtn);
      if (!dest) {
        const hint = document.createElement('span');
        hint.className = 'ai-apply-hint';
        hint.textContent = 'No editable note — create one first.';
        actions.append(hint);
      }
      el.append(body, actions);
    }
    thread.appendChild(el);
  });
  thread.scrollTop = thread.scrollHeight;
}

async function askAi() {
  const panel = $('#ai-panel', view);
  if (!panel || !state.panels.right) return;
  const input = $('#ai-prompt', panel);
  const statusEl = $('#ai-status', panel);
  const sendBtn = $('#ai-send', panel);
  const prompt = (input.value || '').trim();
  statusEl.classList.remove('error');
  if (!prompt) { statusEl.textContent = 'Type what you want the AI to write.'; return; }
  if (prompt.length > AI_PROMPT_MAX_CHARS) {
    showOverlongPromptActions({
      statusEl, input, prompt,
      clearThread: () => { aiThread().messages = []; renderAiThread(); },
      resend: askAi,
    });
    return;
  }
  const thread = aiThread();
  const ch = activeOutlineChapter();
  const history = thread.messages.slice(-6).map((m) => ({
    role: m.role,
    content: m.role === 'assistant' ? (m.markdown || '') : m.content,
  }));
  thread.messages.push({ role: 'user', content: prompt });
  input.value = '';
  sendBtn.disabled = true;
  statusEl.textContent = 'Asking the AI…';
  renderAiThread();
  try {
    const reading = currentReadingPage();
    const res = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/ai-note`, 'POST', {
      chapter: ch ? ch.title : null,
      prompt,
      includeNote: ch ? !!$('#ai-include-note', panel)?.checked : false,
      history,
      source: reading && reading.sourceId !== PAGE_ANCHOR_SOURCE_BOOK ? reading.sourceId : null,
      page: reading ? reading.page : null,
      model: state.aiModel || undefined,
    });
    thread.messages.push({ role: 'assistant', content: '', markdown: res.markdown || '', applied: false });
    const ctxLabel = res.chapter?.title || (res.source ? activeSourceLabel() : null);
    statusEl.textContent = ctxLabel ? `Drafted from “${ctxLabel}”.` : 'Drafted (no chapter context).';
  } catch (err) {
    statusEl.textContent = /LLM not configured/i.test(err.message || '')
      ? 'AI is not configured — set LLM_API_KEY and LLM_MODEL in server/.env, then restart the server.'
      : err.message;
    statusEl.classList.add('error');
  } finally {
    sendBtn.disabled = false;
    renderAiThread();
  }
}

async function applyAiNote(i) {
  const thread = aiThread();
  const msg = thread.messages[i];
  if (!msg || msg.role !== 'assistant' || msg.applied) return;
  const ch = activeOutlineChapter();
  const heading = ch ? ch.title : 'AI notes';
  const statusEl = $('#ai-status', view);
  // Destination: this proposal's picker choice, falling back to the open
  // editable note (else the first editable note). notes.md is never a
  // destination — with no editable note, Apply refuses instead of
  // filing into the master.
  const dests = editableMdNotes();
  const defaultDest = defaultAiApplyDest();
  const dest = (msg.destNote && dests.some((n) => n.name === msg.destNote))
    ? msg.destNote : (defaultDest ? defaultDest.name : null);
  if (!dest) {
    if (statusEl) {
      statusEl.textContent = 'No editable note — create one first.';
      statusEl.classList.add('error');
    }
    return;
  }
  try {
    const { inserted } = await insertIntoNote(dest, heading, msg.markdown, chapterPageAnchor(ch));
    msg.applied = true;
    msg.destNote = dest;
    if (statusEl) {
      statusEl.textContent = inserted
        ? `Inserted under “${heading}” in ${dest}.`
        : `Already in ${dest} — nothing added.`;
    }
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Could not insert: ${err.message}`;
      statusEl.classList.add('error');
    }
    return;
  }
  renderAiThread();
}

/* ---------------- export cells to Markdown ---------------- */

// Plot files exported under notes/assets/ are referenced with relative
// assets/... links in the markdown (portable for download). In the app's
// own previews those links resolve through the asset API route.
function rewriteAssetSrcs(el) {
  const slug = state.project?.slug;
  if (!slug) return;
  $$('img', el).forEach((img) => {
    const src = img.getAttribute('src');
    if (src && src.startsWith('assets/')) {
      img.src = `/api/projects/${encodeURIComponent(slug)}/assets/${src.slice('assets/'.length)}`;
    }
  });
}

async function exportSelectedCells() {
  const indices = [...state.exportSelection].sort((a, b) => a - b);
  if (!indices.length || !state.activeNotebook) return;
  const name = state.activeTabKind === 'lab' && state.activeLab
    ? state.activeLab.name : state.activeNoteName;
  try {
    const res = await apiJson(`/api/projects/${encodeURIComponent(state.project.slug)}/export-cells`, 'POST', {
      notebook: state.activeNotebook, name, cells: indices,
    });
    openCellExportModal(res.markdown, name, res.images || []);
  } catch (err) {
    const status = $('#nb-runall-status', view);
    if (status) status.textContent = `Export failed: ${err.message}`;
  }
}

/* Whole-notebook export: direct download, no preview. The notebook goes
   exactly as the user sees it (open typing sessions committed first,
   unsaved edits and outputs included). The server answers with an
   attachment — .ipynb, .md, or .zip (<base>.md + assets/) when the
   markdown carries plots — and names it in Content-Disposition. */
async function exportWholeNotebook(format) {
  if (!state.activeNotebook) return;
  commitAllNbEdits();
  const name = state.activeTabKind === 'lab' && state.activeLab
    ? state.activeLab.name : state.activeNoteName;
  const base = String(name || 'notebook').replace(/\.ipynb$/i, '');
  try {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(state.project.slug)}/export-notebook`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notebook: state.activeNotebook, name, format }),
      },
    );
    if (!res.ok) {
      let msg = `Export failed (${res.status})`;
      try { const data = await res.json(); if (data && data.error) msg = data.error; } catch { /* keep default */ }
      throw new Error(msg);
    }
    const disposition = res.headers.get('Content-Disposition') || '';
    const named = disposition.match(/filename="([^"]+)"/);
    const fileName = named ? named[1]
      : (format === 'ipynb' ? `${base}.ipynb` : `${base}.md`);
    const blob = await res.blob();
    downloadBlob(blob, fileName, blob.type || 'application/octet-stream');
  } catch (err) {
    const status = $('#nb-runall-status', view);
    if (status) status.textContent = `Export failed: ${err.message}`;
  }
}

function closeCellExportModal() {
  const existing = document.getElementById('cell-export-modal');
  if (existing) existing.remove();
}

/* Preview what the export produces, before anything is written to notes.md.
   Two targets from one preview: [Insert into note] appends under the
   current chapter's ## heading in notes.md; [Download .md] saves the file
   (links resolve when it lives in notes/). */
function openCellExportModal(markdown, name, images) {
  closeCellExportModal();
  const base = String(name || 'notebook').replace(/\.ipynb$/i, '');
  const fileName = `${base}-cells.md`;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay ai-preview-overlay';
  overlay.id = 'cell-export-modal';
  overlay.innerHTML = `
    <div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="cell-export-title">
      <h2 id="cell-export-title">Export cells to Markdown</h2>
      <p class="ai-notice">Deterministic export — no AI. Code as fenced blocks, outputs below,
        plots as files under <code>notes/assets/</code> with relative links.
        ${images.length ? 'Links resolve when this file lives in <code>notes/</code>.' : ''}</p>
      <h3>Preview</h3>
      <div class="ai-skeleton" id="cell-export-preview"></div>
      <h3>Markdown</h3>
      <textarea class="md-editor" id="cell-export-raw" rows="8" readonly spellcheck="false"></textarea>
      <div class="form-error" id="cell-export-error"></div>
      <div class="modal-actions">
        <button type="button" id="cell-export-close">Close</button>
        <button type="button" id="cell-export-copy">Copy</button>
        <button type="button" id="cell-export-download">Download .md</button>
        <button type="button" class="primary" id="cell-export-insert">Insert into note</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const previewEl = $('#cell-export-preview', overlay);
  previewEl.innerHTML = window.marked ? window.marked.parse(markdown || '') : esc(markdown || '');
  rewriteAssetSrcs(previewEl);
  $('#cell-export-raw', overlay).value = markdown || '';
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCellExportModal(); });
  $('#cell-export-close', overlay).addEventListener('click', closeCellExportModal);
  $('#cell-export-copy', overlay).addEventListener('click', async (e) => {
    try {
      await navigator.clipboard.writeText(markdown);
      e.currentTarget.textContent = 'Copied ✓';
      setTimeout(() => { e.currentTarget.textContent = 'Copy'; }, 1500);
    } catch {
      $('#cell-export-error', overlay).textContent = 'Copy failed — select the text manually.';
    }
  });
  $('#cell-export-download', overlay).addEventListener('click', () => {
    downloadBlob(markdown, fileName);
  });
  $('#cell-export-insert', overlay).addEventListener('click', async (e) => {
    const errBox = $('#cell-export-error', overlay);
    const btn = e.currentTarget;
    errBox.textContent = '';
    const ch = activeOutlineChapter();
    const heading = ch ? ch.title : notebookDisplayName();
    btn.disabled = true;
    btn.textContent = 'Inserting…';
    try {
      const { inserted } = await insertIntoNotesMd(heading, markdown, chapterPageAnchor(ch));
      btn.textContent = inserted ? 'Inserted ✓' : 'Already inserted ✓';
    } catch (err) {
      errBox.textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Insert into note';
    }
  });
}

/* ---------------- theme: dark / light ---------------- */

// Manual toggle only (no system-follow): the choice persists in
// localStorage, default is the current light look. The inline script in
// index.html applies the saved theme before first paint.
const THEME_KEY = 'nm-theme';
function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}
function syncThemeToggle() {
  const dark = currentTheme() === 'dark';
  $$('.theme-toggle').forEach((btn) => {
    btn.textContent = dark ? '☀️' : '🌙';
    btn.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
    btn.setAttribute('aria-label', btn.title);
  });
}
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* private mode */ }
  syncThemeToggle();
}
function toggleTheme() {
  setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}
function initThemeToggle() {
  $$('.theme-toggle').forEach((btn) => btn.addEventListener('click', toggleTheme));
  syncThemeToggle();
}

/* ---------------- boot ---------------- */

// Ctrl/Cmd+S saves the markdown note whenever its editor is open,
// even if focus has moved off the textarea (e.g. to a toolbar button).
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's'
    && state.activeNoteKind === 'md' && state.project) {
    e.preventDefault();
    saveActiveMdNote(true);
  }
});

initThemeToggle();
initSync();
route();

// Notebook scroll watch: debounced per-notebook cell save (registered
// once, here at boot so its module-level lets are initialized; the
// #notebook-body element itself is rebuilt on every pane render, so
// the watch lives at the document level, not on the element).
watchNbPositionScroll();

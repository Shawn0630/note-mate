// On-demand Markdown AI — propose markdown text for a notebook markdown
// cell. The user asks in plain language for a note for the notebook they
// are working in; the model returns a PROPOSAL and nothing is written
// until the user presses Apply (client-side, through the notebook PUT
// path). With a cell pinned (its ✨ AI button beside the cell), Apply
// REPLACES that markdown cell in place; with no cell pinned, Apply
// appends a new markdown cell at the end of the notebook. Context: the
// material currently being read (book chapter or deck slides around the
// current page) + the WHOLE notebook (all cells, code and markdown, in
// order, with truncated cell outputs), so the note describes what is
// actually in the notebook.
//
// This writes notebook .ipynb markdown cells ONLY — notes.md is never
// touched. Markdown notes are the user's own writing: Note AI is the
// surface for notes, and it never files into notes.md either (its Apply
// targets editable .md notes). Same rules as Note AI / Code AI:
// proposal only, never auto-writes; 503 when the LLM is not configured.

import { generateText } from './llm.js';
import {
  stripMarkdownFences, MAX_AI_NOTE_CONTEXT_CHARS,
  MAX_AI_NOTE_HISTORY_CHARS, MAX_AI_NOTE_HISTORY_MESSAGES,
} from './aiNote.js';

export const MAX_AI_MD_PROMPT_CHARS = 2000;
export const MAX_AI_MD_CELLS_CHARS = 32768;
export const MAX_AI_MD_RESPONSE_CHARS = 20000;

/**
 * Validate model output as a markdown-cell proposal. Returns the
 * normalized markdown (a whole-reply fence stripped) or throws an Error
 * with `status = 400`.
 */
export function validateAiMdMarkdown(raw) {
  const fail = (msg) => {
    const err = new Error(msg);
    err.status = 400;
    throw err;
  };
  if (typeof raw !== 'string') fail('model output must be markdown text');
  const markdown = stripMarkdownFences(raw).trim();
  if (!markdown) fail('model returned no markdown');
  if (markdown.length > MAX_AI_MD_RESPONSE_CHARS) {
    fail(`model output exceeds the ${MAX_AI_MD_RESPONSE_CHARS}-character limit`);
  }
  // The model returning the JSON proposal shape is the wrong endpoint's
  // output — never treat it as a note.
  if (/^\{/.test(markdown)) {
    let parsed = null;
    try {
      parsed = JSON.parse(markdown);
    } catch {
      parsed = null; // Not JSON — it is markdown that happens to start with {.
    }
    if (parsed && typeof parsed === 'object' && ('outline' in parsed || 'noteSkeleton' in parsed)) {
      fail('model returned a project proposal, not markdown notes');
    }
  }
  return markdown;
}

const MD_PROMPT_RULES = `HARD RULES:
1. Base EVERYTHING on the reading material and the notebook below. NEVER invent page numbers, quotes, formulas, or facts that are not in them. If the material does not cover something the user asked for, say so in one line instead of inventing it.
2. Respond with ONLY the markdown note content — no preamble, no "Here is your note", no code fence around the whole reply.
3. Keep headings to ## or lower, so the cell stays tidy inside the notebook.
4. Keep it focused on what the user asked for; do not pad it with unrelated material.`;

/**
 * Build the prompt for a Markdown AI proposal.
 * @param {{bookTitle: string, chapter: {title: string, startPage: number, endPage: number}|null,
 *   sourceLabel: string, page: number|null, readingText: string,
 *   notebookCells: string, prompt: string, hasTargetCell?: boolean,
 *   history?: {role: 'user'|'assistant', content: string}[]}} input
 */
export function buildAiMdPrompt({ bookTitle, chapter, sourceLabel, page, readingText, notebookCells, prompt, hasTargetCell = false, history = [] }) {
  const parts = [
    'You are a study-note assistant helping the user write markdown notes in a Jupyter notebook while they read a book.',
    '',
    `Book: ${bookTitle || 'Untitled'}`,
  ];
  if (chapter) {
    parts.push(`Reading: ${chapter.title} (pages ${chapter.startPage}–${chapter.endPage})`);
  } else if (sourceLabel) {
    parts.push(`Reading: ${sourceLabel}${page != null ? `, page ${page}` : ''}`);
  }
  if (page != null) parts.push(`The user is on page ${page}.`);
  parts.push('', MD_PROMPT_RULES, '');
  if (hasTargetCell) {
    parts.push('One cell below is marked TARGET — it is the markdown cell the user wants changed. Return its COMPLETE new source: the whole cell, as-is. Never return only the changed lines.',
      '');
  }
  if (readingText) {
    const truncated = readingText.length > MAX_AI_NOTE_CONTEXT_CHARS;
    parts.push('--- Reading material ---', truncated
      ? `${readingText.slice(0, MAX_AI_NOTE_CONTEXT_CHARS)}\n[reading material truncated]`
      : readingText, '');
  }
  if (notebookCells) {
    parts.push('--- The current notebook (all cells, in order; code and markdown, with truncated cell outputs) ---',
      String(notebookCells).slice(0, MAX_AI_MD_CELLS_CHARS), '');
  }
  const turns = (Array.isArray(history) ? history : [])
    .slice(-MAX_AI_NOTE_HISTORY_MESSAGES)
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content ?? '').slice(0, MAX_AI_NOTE_HISTORY_CHARS) }))
    .filter((m) => m.content.trim());
  if (turns.length) {
    parts.push('--- Earlier in this conversation ---');
    for (const t of turns) parts.push(`${t.role === 'assistant' ? 'Assistant' : 'User'}: ${t.content}`);
    parts.push('');
  }
  parts.push(`--- What the user wants ---\n${prompt}`);
  return parts.join('\n');
}

/**
 * Generate a Markdown AI proposal via the LLM. `chapter` is the resolved range
 * from resolveChapterRange / resolvePageRange (or null); `readingText` and
 * `notebookCells` are already capped by the caller. Returns the validated
 * markdown string.
 */
export async function generateAiMd({ bookTitle, chapter, sourceLabel, page, readingText, notebookCells, prompt, hasTargetCell = false, history = [], model, log } = {}) {
  const llmPrompt = buildAiMdPrompt({ bookTitle, chapter, sourceLabel, page, readingText, notebookCells, prompt, hasTargetCell, history });
  const raw = await generateText(llmPrompt, { model, log });
  return validateAiMdMarkdown(raw);
}

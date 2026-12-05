// Compact an over-long AI request — the escape hatch for the 2000-char
// client limit (all three AI tabs block longer prompts). The client sends
// the over-long prompt here, the model compresses it, and the client
// replaces the input with the compacted text and sends it through the
// normal ask flow. No reading context, no history — the request text is
// the whole input. Pure helpers (no I/O, no Express) plus the constants
// the route uses; the route itself lives in src/server.js. Unit-tested
// in tests/aiCompact.test.js; the endpoint in tests/aiCompactEndpoints.test.js.
export const MAX_AI_COMPACT_INPUT_CHARS = 20000;
export const AI_COMPACT_TARGET_CHARS = 1800;

/**
 * Build the compaction prompt: compress `text` to under
 * AI_COMPACT_TARGET_CHARS characters while preserving every requirement,
 * number, name and detail — filler words and repetition go, nothing the
 * request asks for goes. The model returns only the compressed request.
 */
export function buildCompactPrompt(text) {
  return `Compress the following request to under ${AI_COMPACT_TARGET_CHARS} characters. Preserve every requirement, number, name and detail — cut filler words and repetition only, do not drop anything the request asks for. Return only the compressed request, no explanation or preamble.\n\n${String(text ?? '').trim()}`;
}

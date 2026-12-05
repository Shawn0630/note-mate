// Unit tests for the ai-compact prompt builder (src/aiCompact.js) —
// pure, no I/O.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompactPrompt, MAX_AI_COMPACT_INPUT_CHARS, AI_COMPACT_TARGET_CHARS,
} from '../src/aiCompact.js';

test('ai-compact limits: input cap 20000, target under 1800', () => {
  assert.equal(MAX_AI_COMPACT_INPUT_CHARS, 20000);
  assert.equal(AI_COMPACT_TARGET_CHARS, 1800);
});

test('buildCompactPrompt names the 1800-char target and carries the request', () => {
  const text = '  Explain attention in detail, with examples.  ';
  const prompt = buildCompactPrompt(text);
  assert.match(prompt, /under 1800 characters/);
  assert.match(prompt, /Preserve every requirement/);
  assert.match(prompt, /Return only the compressed request/);
  assert.ok(prompt.endsWith('Explain attention in detail, with examples.'));
});

test('buildCompactPrompt keeps the whole long request in the prompt', () => {
  const text = `Requirement ${'x'.repeat(5000)} end.`;
  const prompt = buildCompactPrompt(text);
  assert.ok(prompt.includes(text));
});

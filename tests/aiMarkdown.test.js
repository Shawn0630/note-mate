import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAiMdPrompt, validateAiMdMarkdown, generateAiMd,
  MAX_AI_MD_PROMPT_CHARS, MAX_AI_MD_CELLS_CHARS,
} from '../src/aiMarkdown.js';

test('validateAiMdMarkdown: plain markdown passes through, a whole-reply fence is stripped', () => {
  assert.equal(validateAiMdMarkdown('### What xenc is\n\n- A 5×27 tensor.'), '### What xenc is\n\n- A 5×27 tensor.');
  assert.equal(validateAiMdMarkdown('```markdown\n## Note\n\nText.\n```'), '## Note\n\nText.');
});

test('validateAiMdMarkdown: empty / over-long / project-proposal JSON are rejected', () => {
  assert.throws(() => validateAiMdMarkdown('   '), /no markdown/);
  assert.throws(() => validateAiMdMarkdown(''), /no markdown/);
  assert.throws(() => validateAiMdMarkdown('x'.repeat(20001)), /exceeds/);
  assert.throws(
    () => validateAiMdMarkdown('{"outline": [], "noteSkeleton": {}}'),
    /project proposal/,
  );
});

test('buildAiMdPrompt: chapter + reading text + notebook cells with outputs + rules', () => {
  const prompt = buildAiMdPrompt({
    bookTitle: 'Understanding Deep Learning',
    chapter: { title: 'Transformers', startPage: 221, endPage: 253 },
    sourceLabel: 'Understanding Deep Learning',
    page: 230,
    readingText: 'Attention is all you need.',
    notebookCells: '--- cell 1 (code) ---\nxenc.shape\n[outputs]\ntorch.Size([5, 27])',
    prompt: 'Explain what xenc is in 3 bullets.',
  });
  assert.match(prompt, /Transformers \(pages 221–253\)/);
  assert.match(prompt, /on page 230/);
  assert.match(prompt, /Attention is all you need/);
  assert.match(prompt, /torch\.Size\(\[5, 27\]\)/);
  assert.match(prompt, /Explain what xenc is/);
  assert.match(prompt, /ONLY the markdown note content/);
  assert.match(prompt, /Keep headings to ## or lower/);
});

test('buildAiMdPrompt: TARGET rule appears only with a pinned markdown cell', () => {
  const base = {
    bookTitle: 'B', chapter: null, sourceLabel: 'B', page: 1,
    readingText: '', notebookCells: '--- cell 0 (markdown) ---\n## Notes',
    prompt: 'Summarize this cell.',
  };
  const pinned = buildAiMdPrompt({ ...base, hasTargetCell: true });
  assert.match(pinned, /TARGET — it is the markdown cell the user wants changed/);
  assert.match(pinned, /COMPLETE new source/);
  const unpinned = buildAiMdPrompt(base);
  assert.doesNotMatch(unpinned, /TARGET/);
});

test('buildAiMdPrompt: no chapter says so plainly', () => {
  const prompt = buildAiMdPrompt({
    bookTitle: 'B', chapter: null, sourceLabel: 'B', page: null,
    readingText: '', notebookCells: '', prompt: 'Write a note.',
  });
  assert.match(prompt, /Reading: B/);
  assert.doesNotMatch(prompt, /Chapter text/);
});

test('generateAiMd: stub returns markdown; no config -> 503', async () => {
  const savedStub = process.env.LLM_STUB_RESPONSE;
  const savedEnv = process.env.LLM_ENV_FILE;
  process.env.LLM_ENV_FILE = '/nonexistent/none.env';
  try {
    process.env.LLM_STUB_RESPONSE = '### What xenc is\n\n- A 5×27 tensor of one-hot encodings.';
    const out = await generateAiMd({
      bookTitle: 'B', chapter: null, sourceLabel: 'B', page: 1,
      readingText: '', notebookCells: '', prompt: 'Explain xenc.',
    });
    assert.equal(out, '### What xenc is\n\n- A 5×27 tensor of one-hot encodings.');
  } finally {
    if (savedStub === undefined) delete process.env.LLM_STUB_RESPONSE; else process.env.LLM_STUB_RESPONSE = savedStub;
    if (savedEnv === undefined) delete process.env.LLM_ENV_FILE; else process.env.LLM_ENV_FILE = savedEnv;
  }
  const savedKey = process.env.LLM_API_KEY;
  const savedModel = process.env.LLM_MODEL;
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_MODEL;
  delete process.env.LLM_STUB_RESPONSE;
  process.env.LLM_ENV_FILE = '/nonexistent/none.env';
  try {
    await assert.rejects(
      () => generateAiMd({
        bookTitle: 'B', chapter: null, sourceLabel: 'B', page: 1,
        readingText: '', notebookCells: '', prompt: 'Explain xenc.',
      }),
      (err) => err.code === 'LLM_NOT_CONFIGURED' && err.status === 503,
    );
  } finally {
    if (savedKey !== undefined) process.env.LLM_API_KEY = savedKey;
    if (savedModel !== undefined) process.env.LLM_MODEL = savedModel;
    if (savedStub !== undefined) process.env.LLM_STUB_RESPONSE = savedStub;
    if (savedEnv === undefined) delete process.env.LLM_ENV_FILE; else process.env.LLM_ENV_FILE = savedEnv;
  }
});

test('caps: prompt and cell constants are sane (whole-notebook budget)', () => {
  assert.equal(MAX_AI_MD_PROMPT_CHARS, 2000);
  assert.equal(MAX_AI_MD_CELLS_CHARS, 32768);
});

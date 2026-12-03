import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-inline-suggest-'));
process.env.DATA_DIR = tmp;
// No real .env: the stub (or its absence) decides everything here.
process.env.LLM_ENV_FILE = path.join(tmp, 'no-such.env');
// Ollama is not installed on this VM: default its host to a closed port
// so the pre-existing tests hit "connection refused" instantly and fall
// back to Gemini exactly as before. The Ollama tests override per-test.
process.env.OLLAMA_HOST = 'http://127.0.0.1:1';

const { default: app, inlineSuggestPrompt } = await import('../src/server.js');

let server;
let base;
// Stub Ollama: records the last request body; its behaviour is set per
// test via `ollamaBehavior` ({status, body} or {hang: true}).
let ollamaServer;
let ollamaBase;
let ollamaLastBody = null;
const ollamaDefaultBehavior = { status: 200, body: { response: '.zeros(3, 4)' } };
let ollamaBehavior = { ...ollamaDefaultBehavior };

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  ollamaServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { ollamaLastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { ollamaLastBody = null; }
      if (ollamaBehavior.hang) return; // never respond; the client aborts on timeout
      res.writeHead(ollamaBehavior.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ollamaBehavior.body));
    });
  });
  await new Promise((resolve) => { ollamaServer.listen(0, '127.0.0.1', resolve); });
  ollamaBase = `http://127.0.0.1:${ollamaServer.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => ollamaServer.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

const post = async (body) => {
  const res = await fetch(`${base}/api/inline-suggest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

// Run fn with the given env vars set (restored after).
const withEnv = async (overrides, fn) => {
  const saved = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
    process.env[k] = overrides[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
};

// Run fn with LLM_STUB_RESPONSE set to value (restored after).
const withStub = (value, fn) => withEnv({ LLM_STUB_RESPONSE: value }, fn);

// Run fn with Ollama pointed at the stub, with the given stub behaviour.
const withOllama = async (behavior, fn) => {
  ollamaBehavior = behavior;
  ollamaLastBody = null;
  try {
    return await withEnv({ OLLAMA_HOST: ollamaBase }, fn);
  } finally {
    ollamaBehavior = { ...ollamaDefaultBehavior };
  }
};

test('POST /api/inline-suggest: 400 on bad language / missing / empty / oversize code', async () => {
  const cases = [
    [{ language: 'ruby', code: 'x.', line: 1, column: 2 }, /language must be python, javascript, or java/],
    [{ language: 'python', line: 1, column: 0 }, /code must be a non-empty string/],
    [{ language: 'python', code: '   ', line: 1, column: 0 }, /code must be a non-empty string/],
    [{ language: 'python', code: 'x'.repeat(200 * 1024 + 1), line: 1, column: 1 }, /exceeds/],
  ];
  for (const [body, re] of cases) {
    const { status, json } = await post(body);
    assert.equal(status, 400, JSON.stringify(json));
    assert.match(json.error, re);
  }
});

test('POST /api/inline-suggest: 400 on out-of-range line / column', async () => {
  const code = 'import torch\nx = torch';
  const cases = [
    [{ language: 'python', code, line: 0, column: 0 }, /line must be/],
    [{ language: 'python', code, line: 3, column: 0 }, /line must be/],
    [{ language: 'python', code, line: 2, column: 10 }, /column must be/],
    [{ language: 'python', code, line: 2, column: -1 }, /column must be/],
  ];
  for (const [body, re] of cases) {
    const { status, json } = await post(body);
    assert.equal(status, 400, JSON.stringify(json));
    assert.match(json.error, re);
  }
});

test('POST /api/inline-suggest: stub echoing the whole line returns only the rest', async () => {
  await withStub('x = torch.zeros(3, 4)', async () => {
    const { status, json } = await post({ language: 'python', code: 'import torch\nx = torch', line: 2, column: 9 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, '.zeros(3, 4)');
  });
});

test('POST /api/inline-suggest: stub continuation is returned as-is', async () => {
  await withStub('foo()', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = ', line: 1, column: 4 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, 'foo()');
  });
});

test('POST /api/inline-suggest: only the first line, fences stripped', async () => {
  await withStub('foo()\nbar()', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = ', line: 1, column: 4 });
    assert.equal(json.suggestion, 'foo()');
  });
  await withStub('```python\nfoo()\n```', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = ', line: 1, column: 4 });
    assert.equal(json.suggestion, 'foo()');
  });
});

test('POST /api/inline-suggest: stub equal to the typed prefix suggests nothing', async () => {
  await withStub('x = torch', async () => {
    const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, '');
  });
});

test('POST /api/inline-suggest: unconfigured LLM degrades to an empty suggestion', async () => {
  const saved = process.env.LLM_STUB_RESPONSE;
  delete process.env.LLM_STUB_RESPONSE;
  try {
    const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.suggestion, '');
  } finally {
    if (saved !== undefined) process.env.LLM_STUB_RESPONSE = saved;
  }
});

test('POST /api/inline-suggest: Ollama middle wins, FIM request verified', async () => {
  // The Gemini stub answers something different, so a Gemini answer
  // would be visible here — the result must be Ollama's middle.
  await withStub('x = torch.gemini()', async () => {
    await withOllama({ status: 200, body: { response: '.zeros(3, 4)' } }, async () => {
      const { status, json } = await post({
        language: 'python', code: 'import torch\nx = torch\ny = 2', line: 2, column: 9,
      });
      assert.equal(status, 200, JSON.stringify(json));
      assert.equal(json.suggestion, '.zeros(3, 4)');
    });
  });
  assert.equal(ollamaLastBody.model, 'qwen2.5-coder:1.5b-base');
  assert.equal(ollamaLastBody.stream, false);
  assert.equal(ollamaLastBody.raw, true);
  assert.deepEqual(ollamaLastBody.options, { temperature: 0, num_predict: 40, stop: ['\n'] });
  assert.equal(ollamaLastBody.prompt,
    '<|fim_prefix|>import torch\nx = torch<|fim_suffix|>\ny = 2<|fim_middle|>');
});

test('POST /api/inline-suggest: Ollama unreachable falls back to Gemini', async () => {
  await withStub('x = torch.gemini()', async () => {
    await withEnv({ OLLAMA_HOST: 'http://127.0.0.1:1' }, async () => {
      const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
      assert.equal(status, 200, JSON.stringify(json));
      assert.equal(json.suggestion, '.gemini()');
    });
  });
});

test('POST /api/inline-suggest: Ollama empty / non-200 falls back to Gemini', async () => {
  await withStub('x = torch.gemini()', async () => {
    await withOllama({ status: 200, body: { response: '' } }, async () => {
      const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
      assert.equal(status, 200, JSON.stringify(json));
      assert.equal(json.suggestion, '.gemini()');
    });
    await withOllama({ status: 500, body: { error: 'boom' } }, async () => {
      const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
      assert.equal(status, 200, JSON.stringify(json));
      assert.equal(json.suggestion, '.gemini()');
    });
  });
});

test('POST /api/inline-suggest: Ollama hang times out and falls back to Gemini', async () => {
  await withStub('x = torch.gemini()', async () => {
    await withOllama({ hang: true }, async () => {
      await withEnv({ INLINE_SUGGEST_OLLAMA_TIMEOUT_MS: '50' }, async () => {
        const { status, json } = await post({ language: 'python', code: 'x = torch', line: 1, column: 9 });
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.suggestion, '.gemini()');
      });
    });
  });
});

// ---- JavaScript / Java ghosts (same Ollama-first chain) ----

test('POST /api/inline-suggest: javascript ghost comes from Ollama', async () => {
  await withStub('arr.map.gemini()', async () => {
    await withOllama({ status: 200, body: { response: '.filter(Boolean)' } }, async () => {
      const { status, json } = await post({
        language: 'javascript', code: 'const arr = [1, 2, 3];\narr.map', line: 2, column: 7,
      });
      assert.equal(status, 200, JSON.stringify(json));
      assert.equal(json.suggestion, '.filter(Boolean)');
    });
  });
  // The FIM prompt is language-agnostic: same tokens, JS code inside.
  assert.equal(ollamaLastBody.prompt,
    '<|fim_prefix|>const arr = [1, 2, 3];\narr.map<|fim_suffix|><|fim_middle|>');
});

test('POST /api/inline-suggest: java ghost falls back to Gemini when Ollama is down', async () => {
  await withStub('s.length()', async () => {
    await withEnv({ OLLAMA_HOST: 'http://127.0.0.1:1' }, async () => {
      const { status, json } = await post({
        language: 'java', code: 'String s = "hi";\ns', line: 2, column: 1,
      });
      assert.equal(status, 200, JSON.stringify(json));
      assert.equal(json.suggestion, '.length()');
    });
  });
});

test('inlineSuggestPrompt names the language in the prompt and the fence', () => {
  const py = inlineSuggestPrompt('python', 'x = torch');
  assert.match(py, /current line of Python code/);
  assert.match(py, /```python\nx = torch\n```/);
  const js = inlineSuggestPrompt('javascript', 'arr.map');
  assert.match(js, /current line of JavaScript code/);
  assert.match(js, /```javascript\narr\.map\n```/);
  const java = inlineSuggestPrompt('java', 's');
  assert.match(java, /current line of Java code/);
  assert.match(java, /```java\ns\n```/);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-exec-staging-'));
process.env.DATA_DIR = tmp;

const { default: app, pythonSessions } = await import('../src/server.js');

let server;
let base;

const NAMES = 'emma\nolivia\nava\n';

async function writeProject(slug, project) {
  const dir = path.join(tmp, 'projects', slug);
  await fs.mkdir(path.join(dir, 'notes'), { recursive: true });
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project));
  await fs.writeFile(path.join(dir, 'notes', 'notes.md'), `# ${slug}\n`);
  return dir;
}

before(async () => {
  // A project whose notebook has NO repo of its own, but the project
  // imported exactly one repo holding data/names.txt (his case:
  // bigrams-nn-torch.ipynb in large-language-model).
  const norepo = await writeProject('fixture-norepo', {
    slug: 'fixture-norepo', title: 'Fixture NoRepo', kind: 'pdf',
    sourceType: 'file', file: 'source.pdf', outline: [], chapterMap: {},
    materials: [], sections: [],
  });
  await fs.mkdir(path.join(norepo, 'repo-files', 'single-repo', 'data'), { recursive: true });
  await fs.writeFile(path.join(norepo, 'repo-files', 'single-repo', 'data', 'names.txt'), NAMES);

  // Same shape, but TWO repos: no single obvious root, so no staging.
  const multi = await writeProject('fixture-multirepo', {
    slug: 'fixture-multirepo', title: 'Fixture Multi', kind: 'pdf',
    sourceType: 'file', file: 'source.pdf', outline: [], chapterMap: {},
    materials: [], sections: [],
  });
  for (const repo of ['repo-a', 'repo-b']) {
    await fs.mkdir(path.join(multi, 'repo-files', repo, 'data'), { recursive: true });
    await fs.writeFile(path.join(multi, 'repo-files', repo, 'data', 'names.txt'), NAMES);
  }

  // A repo notebook (existing behaviour): the entry carries repoId +
  // repoPath, the run's CWD is the notebook's repo folder.
  const reponb = await writeProject('fixture-reponb', {
    slug: 'fixture-reponb', title: 'Fixture RepoNb', kind: 'pdf',
    sourceType: 'file', file: 'source.pdf', outline: [], chapterMap: {},
    materials: [],
    sections: [{
      id: '002-makemore-bigrams', name: '002-makemore-bigrams',
      notebooks: [{
        name: 'makemore_Bigrams.ipynb',
        path: '002-makemore-bigrams/makemore_Bigrams.ipynb',
        repoId: 'single-repo',
        repoPath: '002-makemore-bigrams/makemore_Bigrams.ipynb',
      }],
    }],
  });
  await fs.mkdir(path.join(reponb, 'repo-files', 'single-repo', 'data'), { recursive: true });
  await fs.writeFile(path.join(reponb, 'repo-files', 'single-repo', 'data', 'names.txt'), NAMES);

  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  // Sessions hold live python processes: kill them or node --test
  // never drains (their handles keep the event loop alive).
  pythonSessions.closeAll();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

const post = async (body) => {
  const res = await fetch(`${base}/api/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};

test('repo-less notebook: repo-root-relative open() reads the project repo file', async () => {
  const { status, json } = await post({
    language: 'python',
    code: "print(open('data/names.txt').read())",
    notebook: { slug: 'fixture-norepo', path: 'scratch.ipynb' },
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.exitCode, 0, JSON.stringify(json));
  assert.ok(json.stdout.includes('emma'), JSON.stringify(json));
});

test('repo-less notebook: run-all mode stages the same way', async () => {
  const { status, json } = await post({
    language: 'python',
    cells: [
      { source: 'import math' },
      { source: "words = open('data/names.txt').read().splitlines()\nprint(len(words))" },
    ],
    notebook: { slug: 'fixture-norepo', path: 'scratch.ipynb' },
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.results[1].exitCode, 0, JSON.stringify(json));
  assert.ok(json.results[1].stdout.includes('3'), JSON.stringify(json));
});

test('repo-less notebook: the old ../data path still fails (it runs at the repo root)', async () => {
  const { status, json } = await post({
    language: 'python',
    code: "open('../data/names.txt').read()",
    notebook: { slug: 'fixture-norepo', path: 'scratch.ipynb' },
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.exitCode, 1, JSON.stringify(json));
  assert.match(json.stderr, /FileNotFoundError/);
});

test('multi-repo project: no staging, the file is not found', async () => {
  const { status, json } = await post({
    language: 'python',
    code: "open('data/names.txt').read()",
    notebook: { slug: 'fixture-multirepo', path: 'scratch.ipynb' },
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.exitCode, 1, JSON.stringify(json));
  assert.match(json.stderr, /FileNotFoundError/);
});

test('repo notebook: ../data still resolves from its repo folder (unchanged)', async () => {
  const { status, json } = await post({
    language: 'python',
    code: "print(open('../data/names.txt').read())",
    notebook: { slug: 'fixture-reponb', path: '002-makemore-bigrams/makemore_Bigrams.ipynb' },
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.exitCode, 0, JSON.stringify(json));
  assert.ok(json.stdout.includes('emma'), JSON.stringify(json));
});

test('no notebook in the request: nothing staged (unchanged)', async () => {
  const { status, json } = await post({
    language: 'python',
    code: "open('data/names.txt').read()",
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.exitCode, 1, JSON.stringify(json));
  assert.match(json.stderr, /FileNotFoundError/);
});

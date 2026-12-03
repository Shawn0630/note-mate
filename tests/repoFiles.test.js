import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'nm-repo-files-'));
process.env.DATA_DIR = tmp;

const { default: app } = await import('../src/server.js');

let server;
let base;

async function writeProject(slug, project) {
  const dir = path.join(tmp, 'projects', slug);
  await fs.mkdir(path.join(dir, 'notes'), { recursive: true });
  await fs.writeFile(path.join(dir, 'project.json'), JSON.stringify(project));
  await fs.writeFile(path.join(dir, 'notes', 'notes.md'), `# ${slug}\n`);
  return dir;
}

const PROJECT = (slug) => ({
  slug, title: `Fixture ${slug}`, kind: 'pdf',
  sourceType: 'file', file: 'source.pdf', outline: [], chapterMap: {},
  materials: [], sections: [],
});

before(async () => {
  // One repo: a nested data/ dir, a file at the repo root, a .git dir
  // that must stay hidden, and a 7-deep chain that hits the depth cap.
  const single = await writeProject('fixture-single', PROJECT('fixture-single'));
  await fs.mkdir(path.join(single, 'repo-files', 'single-repo', 'data'), { recursive: true });
  await fs.writeFile(path.join(single, 'repo-files', 'single-repo', 'data', 'names.txt'), 'emma\nolivia\n');
  await fs.writeFile(path.join(single, 'repo-files', 'single-repo', 'data', 'words.txt'), 'hello\n');
  await fs.mkdir(path.join(single, 'repo-files', 'single-repo', 'src'), { recursive: true });
  await fs.writeFile(path.join(single, 'repo-files', 'single-repo', 'src', 'model.py'), 'x = 1\n');
  await fs.writeFile(path.join(single, 'repo-files', 'single-repo', 'README.md'), '# repo\n');
  await fs.mkdir(path.join(single, 'repo-files', 'single-repo', '.git'), { recursive: true });
  await fs.writeFile(path.join(single, 'repo-files', 'single-repo', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.mkdir(path.join(single, 'repo-files', 'single-repo', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'),
    { recursive: true });
  await fs.writeFile(
    path.join(single, 'repo-files', 'single-repo', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'deep.txt'),
    'too deep\n');

  // Two repos: both must be listed.
  const multi = await writeProject('fixture-multi', PROJECT('fixture-multi'));
  for (const repo of ['repo-a', 'repo-b']) {
    await fs.mkdir(path.join(multi, 'repo-files', repo, 'data'), { recursive: true });
    await fs.writeFile(path.join(multi, 'repo-files', repo, 'data', 'names.txt'), 'emma\n');
  }

  // No repo-files dir at all.
  await writeProject('fixture-norepo', PROJECT('fixture-norepo'));

  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
});

const get = async (slug) => {
  const res = await fetch(`${base}/api/projects/${encodeURIComponent(slug)}/repo-files`);
  return { status: res.status, body: await res.json() };
};

const findNode = (nodes, name) => (nodes || []).find((n) => n.name === name);

test('single repo: nested data dir, root file, sorted dirs-first', async () => {
  const { status, body } = await get('fixture-single');
  assert.equal(status, 200);
  assert.equal(body.truncated, true); // the 7-deep chain bites the depth cap
  assert.equal(body.repos.length, 1);
  const repo = body.repos[0];
  assert.equal(repo.name, 'single-repo');
  // Dirs first, then files, alphabetical within each.
  assert.deepEqual(repo.children.map((c) => c.name), ['a', 'data', 'src', 'README.md']);
  const data = findNode(repo.children, 'data');
  assert.equal(data.kind, 'dir');
  assert.deepEqual(data.children.map((c) => c.name), ['names.txt', 'words.txt']);
  const names = findNode(data.children, 'names.txt');
  assert.equal(names.kind, 'file');
  assert.equal(names.path, 'data/names.txt');
  assert.equal(findNode(repo.children, 'README.md').path, 'README.md');
  assert.equal(findNode(repo.children, 'src').children[0].path, 'src/model.py');
});

test('single repo: dot-entries are hidden', async () => {
  const { body } = await get('fixture-single');
  const repo = body.repos[0];
  assert.equal(findNode(repo.children, '.git'), undefined);
});

test('single repo: depth cap stops at 6 and truncates', async () => {
  const { body } = await get('fixture-single');
  let node = findNode(body.repos[0].children, 'a');
  for (const name of ['b', 'c', 'd', 'e']) {
    node = findNode(node.children, name);
    assert.ok(node, `missing dir ${name} at depth`);
  }
  // 'f' is depth 6 and is listed; 'g' (depth 7) is not, and the cap
  // marks the listing truncated.
  const f = findNode(node.children, 'f');
  assert.ok(f);
  assert.deepEqual(f.children, []);
  assert.equal(body.truncated, true);
});

test('two repos: both listed, alphabetical', async () => {
  const { status, body } = await get('fixture-multi');
  assert.equal(status, 200);
  assert.equal(body.truncated, false);
  assert.deepEqual(body.repos.map((r) => r.name), ['repo-a', 'repo-b']);
  assert.equal(findNode(body.repos[0].children, 'data').children[0].path, 'data/names.txt');
});

test('project with no repo-files dir: empty repos, not an error', async () => {
  const { status, body } = await get('fixture-norepo');
  assert.equal(status, 200);
  assert.deepEqual(body, { repos: [], truncated: false });
});

test('unknown project: 404', async () => {
  const { status, body } = await get('no-such-project');
  assert.equal(status, 404);
  assert.equal(body.error, 'project not found');
});

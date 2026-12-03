import { test } from 'node:test';
import assert from 'node:assert/strict';
import { completeJava } from '../src/javaComplete.js';

const names = (r) => r.map((c) => c.name);

test('javaComplete: String members from a declaration', () => {
  const r = completeJava('String s = "hi";\ns.', 2, 2);
  assert.ok(names(r).includes('length'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('charAt'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('substring'), JSON.stringify(names(r)));
  assert.ok(!names(r).includes('valueOf'), JSON.stringify(names(r))); // static, not instance
  assert.ok(r.length <= 50);
});

test('javaComplete: member prefix filters (s.le → length)', () => {
  assert.deepEqual(names(completeJava('String s = "hi";\ns.le', 2, 4)), ['length']);
});

test('javaComplete: generic collection strips its type arguments', () => {
  const code = 'import java.util.ArrayList;\nArrayList<String> list = new ArrayList<>();\nlist.';
  const r = completeJava(code, 3, 5);
  assert.ok(names(r).includes('add'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('get'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('size'), JSON.stringify(names(r)));
});

test('javaComplete: var + new infers the type', () => {
  const r = completeJava('var m = new HashMap<String, Integer>();\nm.', 2, 2);
  assert.ok(names(r).includes('put'), JSON.stringify(names(r)));
  assert.ok(names(r).includes('get'), JSON.stringify(names(r)));
});

test('javaComplete: class-name receiver offers statics only', () => {
  assert.deepEqual(names(completeJava('String.', 1, 7)), ['valueOf', 'format', 'join']);
  const math = names(completeJava('Math.', 1, 5));
  assert.ok(math.includes('sqrt'), JSON.stringify(math));
  assert.ok(math.includes('PI'), JSON.stringify(math));
});

test('javaComplete: System offers its fields and statics', () => {
  const r = names(completeJava('System.', 1, 7));
  assert.ok(r.includes('out'), JSON.stringify(r));
  assert.ok(r.includes('currentTimeMillis'), JSON.stringify(r));
});

test('javaComplete: this offers own methods plus Object', () => {
  const code = 'class Foo {\n  void helper() {}\n  void run() { this.';
  const r = names(completeJava(code, 3, 20));
  assert.ok(r.includes('helper'), JSON.stringify(r));
  assert.ok(r.includes('run'), JSON.stringify(r));
  assert.ok(r.includes('toString'), JSON.stringify(r));
});

test('javaComplete: arrays offer length plus Object members', () => {
  const r = names(completeJava('String[] arr = {};\narr.', 2, 4));
  assert.ok(r.includes('length'), JSON.stringify(r));
  assert.ok(r.includes('toString'), JSON.stringify(r));
});

test('javaComplete: string literal receiver is a String', () => {
  const r = names(completeJava('"hi".', 1, 5));
  assert.ok(r.includes('length'), JSON.stringify(r));
  assert.ok(r.includes('toUpperCase'), JSON.stringify(r));
});

test('javaComplete: primitives have no members', () => {
  assert.deepEqual(completeJava('int n = 3;\nn.', 2, 2), []);
});

test('javaComplete: unknown receiver completes to nothing', () => {
  assert.deepEqual(completeJava('int a = 1;\nx.', 2, 2), []);
});

test('javaComplete: bare prefix offers declared names, classes and keywords', () => {
  const r = names(completeJava('String s = "hi";\nStr', 2, 3));
  assert.ok(r.includes('String'), JSON.stringify(r));
  assert.ok(r.includes('StringBuilder'), JSON.stringify(r));
  const r2 = names(completeJava('String s = "hi";\ns', 2, 1));
  assert.ok(r2.includes('s'), JSON.stringify(r2));
});

test('javaComplete: bad input degrades to []', () => {
  assert.deepEqual(completeJava('', 1, 0), []);
  assert.deepEqual(completeJava('x.', 0, 0), []);
  assert.deepEqual(completeJava('x.', 1, 99), []);
  assert.deepEqual(completeJava('x.', 2, 0), []);
});

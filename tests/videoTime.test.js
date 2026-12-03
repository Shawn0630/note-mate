import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatVideoSeconds } from '../public/videoTime.js';

test('formatVideoSeconds: zero and sub-minute', () => {
  assert.equal(formatVideoSeconds(0), '0:00');
  assert.equal(formatVideoSeconds(45), '0:45');
  assert.equal(formatVideoSeconds(5), '0:05');
});

test('formatVideoSeconds: minutes, no hour padding', () => {
  assert.equal(formatVideoSeconds(60), '1:00');
  assert.equal(formatVideoSeconds(303), '5:03');
  assert.equal(formatVideoSeconds(3599), '59:59');
});

test('formatVideoSeconds: hours', () => {
  assert.equal(formatVideoSeconds(3600), '1:00:00');
  assert.equal(formatVideoSeconds(4528), '1:15:28');
  assert.equal(formatVideoSeconds(86399), '23:59:59');
});

test('formatVideoSeconds: floors fractions and clamps bad input', () => {
  assert.equal(formatVideoSeconds(90.9), '1:30');
  assert.equal(formatVideoSeconds(-30), '0:00');
  assert.equal(formatVideoSeconds(NaN), '0:00');
  assert.equal(formatVideoSeconds(undefined), '0:00');
});

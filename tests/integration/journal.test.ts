import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Journal } from '../../src/journal.ts';

const dir = fileURLToPath(new URL(`../../.data/journal-${process.pid}/`, import.meta.url));
mkdirSync(dir, { recursive: true });
after(() => rmSync(dir, { recursive: true, force: true }));

test('nothing saved yet reads as null, and a saved value comes back', () => {
  const j = new Journal<{ n: number }>(`${dir}a.json`);
  assert.equal(j.load(), null);
  j.save({ n: 1 }); j.save({ n: 2 });
  assert.deepEqual(new Journal(`${dir}a.json`).load(), { n: 2 });
});

test('a write torn at any byte leaves the old value', () => {
  const j = new Journal<{ n: number }>(`${dir}b.json`), next = new Journal<{ n: number }>(`${dir}next.json`);
  j.save({ n: 1 }); next.save({ n: 2 });
  const whole = readFileSync(next.path);
  for (let cut = 0; cut <= whole.length; cut++) {
    writeFileSync(`${j.path}.tmp`, whole.subarray(0, cut));
    assert.deepEqual(j.load(), { n: 1 });
  }
  j.save({ n: 3 });
  assert.deepEqual(j.load(), { n: 3 });
});

test('a damaged file is never mistaken for a first start', () => {
  const j = new Journal<{ n: number }>(`${dir}c.json`);
  j.save({ n: 1 });
  const whole = readFileSync(j.path);
  writeFileSync(j.path, whole.subarray(0, whole.length - 1));
  assert.throws(() => j.load(), /damaged/);
  writeFileSync(`${j.path}.tmp`, whole); // a complete temp file can stand in for it
  assert.deepEqual(j.load(), { n: 1 });
});

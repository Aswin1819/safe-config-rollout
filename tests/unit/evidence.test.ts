import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, type Heard, type LocalRule, type Situation } from '../../src/evidence.ts';
import { TIMING as t } from '../../src/timing.ts';

const peer = (p: Partial<Heard>): Heard => ({ node: 'x', version: 1, health: 'ok', hears: true, undid: null, undidFor: 0, age: 0, ...p });
const at = (s: Partial<Situation>): Situation =>
  ({ phase: 'trial', version: 2, previous: 1, serving: true, silentFor: 0, sickFor: -1, peers: [], turn: 0.5, ...s });
const why = (rule: LocalRule, s: Partial<Situation>): string => { const v = decide(rule, at(s), t); return v.act === 'undo' ? v.why : 'stay'; };
const long = t.lease + 1000;

test('the timer undoes a silent trial and never an accepted change', () => {
  assert.equal(why('timer', { silentFor: t.lease - 1 }), 'stay');
  assert.equal(why('timer', { silentFor: t.lease }), 'lease');
  assert.equal(why('timer', { phase: 'probation', silentFor: 1e9, sickFor: 1e9 }), 'stay');
});
test('the watchdog acts on sick and cut off together, not on one of them', () => {
  assert.equal(why('watchdog', { phase: 'probation', silentFor: t.silence, sickFor: t.sickFor }), 'sick-and-cut-off');
  assert.equal(why('watchdog', { phase: 'probation', silentFor: 1e9 }), 'stay');
  assert.equal(why('watchdog', { phase: 'probation', sickFor: 1e9 }), 'stay');
});
test('compare: silence is the change\'s fault only if unchanged nodes still hear', () => {
  assert.equal(why('compare', { silentFor: long, peers: [peer({ hears: true })] }), 'only-we-are-cut-off');
  assert.equal(why('compare', { silentFor: long, peers: [peer({ hears: false })] }), 'stay');
  assert.equal(why('compare', { silentFor: long, peers: [peer({ hears: true }), peer({ version: 2, hears: true })] }), 'stay', 'another changed node hears, so the change does not cut the path');
  assert.equal(why('compare', { silentFor: long }), 'isolated');
});
test('compare: holding on has a limit, unless going back is visibly worse', () => {
  const silentFor = t.holdCap;
  assert.equal(why('compare', { silentFor, peers: [peer({ hears: false })] }), 'hold-limit');
  assert.equal(why('compare', { silentFor, peers: [peer({ hears: false, health: 'sick' })] }), 'stay');
  assert.equal(why('compare', { silentFor, serving: false, peers: [peer({ hears: false, health: 'sick' })] }), 'hold-limit', 'an idle node proves nothing');
});
test('compare: answers older than the trouble do not count', () => {
  const s = { sickFor: 5000, peers: [peer({ age: 4000 })] };
  assert.equal(why('compare', s), 'stay');
  assert.equal(why('compare', { ...s, peers: [peer({ age: 1000 })] }), 'sick-here-only');
  assert.equal(why('compare', { ...s, peers: [peer({ age: 1000, health: 'idle' })] }), 'stay');
  const idle = peer({ age: 1000, health: 'idle' });
  assert.equal(why('compare', { ...s, peers: [peer({ age: 1000 }), idle, idle] }), 'sick-here-only', 'idle nodes have no vote');
});
test('compare: with nobody left to compare, nodes go back one after another', () => {
  const peers = [peer({ version: 2, hears: false })];
  assert.equal(why('compare', { silentFor: t.lease + 0.5 * t.turns - 1, peers }), 'stay');
  assert.equal(why('compare', { silentFor: t.lease + 0.5 * t.turns, peers }), 'my-turn');
});
test('compare, after acceptance: silence alone never undoes, a failed attempt by others stops the rest', () => {
  const s = { phase: 'probation' as const, silentFor: long, sickFor: long };
  assert.equal(why('compare', { ...s, sickFor: -1, peers: [peer({ version: 2 })] }), 'stay');
  const tried = (health: 'ok' | 'sick' | 'idle', undidFor = t.settle) => peer({ undid: 2, undidFor, health });
  assert.equal(why('compare', { ...s, peers: [tried('ok')] }), 'peer-got-better');
  assert.equal(why('compare', { ...s, turn: 0, peers: [tried('sick')] }), 'stay');
  assert.equal(why('compare', { ...s, turn: 1, peers: [tried('ok', 1000)] }), 'stay', 'too early to trust');
  assert.equal(why('compare', { ...s, turn: 0, peers: [peer({ version: 2, health: 'sick' })] }), 'my-turn');
  assert.equal(why('compare', { ...s, silentFor: 0, peers: [tried('ok')] }), 'stay', 'the control plane is there, so it decides');
});
test('no rule ever touches a settled node', () => {
  for (const rule of ['none', 'timer', 'watchdog', 'compare'] as const) assert.equal(why(rule, { phase: 'settled', silentFor: 1e9, sickFor: 1e9 }), 'stay');
});

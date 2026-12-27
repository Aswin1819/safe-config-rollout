import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_CAPACITY } from '../../src/app.ts';
import { chaos } from '../../src/chaos.ts';
import { Agent, firstDisk } from '../../src/agent.ts';
import { BASE, cheapSigner, directiveBody, type Settings } from '../../src/config.ts';
import { Controller, firstControlDisk, signBundle, type ControlDisk } from '../../src/controller.ts';
import { worstCapacity, type Possible } from '../../src/fleet.ts';
import { policy } from '../../src/policy.ts';
import { rng } from '../../src/rng.ts';
import { scenario } from '../../src/scenarios.ts';
import { simulate } from '../../src/sim.ts';
import { TIMING } from '../../src/timing.ts';

const key = cheapSigner('k');
const nodes = Array.from({ length: 10 }, (_, i) => ({ node: `n${i}`, cell: `c${i % 2}`, uplink: 'a' }));

test('I5: worst capacity equals the minimum over every mix of versions', () => {
  const random = rng(5);
  const versions: Settings[] = [BASE, { ...BASE, drain: ['a'] }, { ...BASE, drain: ['b'] }];
  for (let round = 0; round < 200; round++) {
    const cell: Possible[] = Array.from({ length: 5 }, (_, i) => ({
      info: { node: `n${i}`, cell: 'c', uplink: i % 2 ? 'b' : 'a' }, outOfService: random() < 0.2,
      settings: versions.filter(() => random() < 0.6),
    })).map((n) => n.settings.length ? n : { ...n, settings: [BASE] });
    let least = Infinity;
    const walk = (i: number, sum: number): void => {
      if (i === cell.length) { least = Math.min(least, sum); return; }
      for (const s of cell[i]!.settings) walk(i + 1, sum + (!cell[i]!.outOfService && !s.drain.includes(cell[i]!.info.uplink) ? NODE_CAPACITY : 0));
    };
    walk(0, 0);
    assert.equal(worstCapacity(cell), least);
  }
});
test('I6: a decision to undo is on disk before any node is told, and survives a restart', () => {
  let disk: ControlDisk = firstControlDisk(signBundle(1, BASE, key));
  const start = (now: number) => new Controller({ policy: policy('canary-auto'), timing: TIMING, nodes, signer: key }, { save: (d) => { disk = d; } }, disk, now);
  let c = start(0);
  const say = (version: number, health: 'ok' | 'sick', now: number) => {
    for (const n of nodes) c.handle({ node: n.node, cell: n.cell, version, previous: 1, phase: 'settled', attempt: 1, seq: 0, replaced: [], health, up: true, received: 10, util: 0.1, undid: null }, now);
  };
  for (let s = 1; s <= 12; s++) { say(1, 'ok', s * 1000); c.tick(s * 1000); }
  c.submit(signBundle(2, { ...BASE, rules: 90 }, key), 'normal', 12_000);
  const canary = disk.rollout!.waves[0]![0]!;
  for (let s = 13; s < 30; s++) {
    for (const n of nodes) c.handle({ node: n.node, cell: n.cell, version: n.node === canary ? 2 : 1, previous: 1, phase: 'trial', attempt: 2, seq: 0, replaced: [], health: n.node === canary ? 'sick' : 'ok', up: true, received: 10, util: 0.1, undid: null }, s * 1000);
    c.tick(s * 1000);
    assert.deepEqual(disk.rollout, c.disk.rollout, 'every decision is stored at once');
  }
  assert.equal(disk.rollout!.status, 'undone');
  const before = c.handle({ node: canary, cell: 'c0', version: 2, previous: 1, phase: 'trial', attempt: 2, seq: 0, replaced: [], health: 'sick', up: true, received: 1, util: 0, undid: null }, 30_000).directive;
  c = start(31_000);
  const after = c.handle({ node: canary, cell: 'c0', version: 2, previous: 1, phase: 'trial', attempt: 2, seq: 0, replaced: [], health: 'sick', up: true, received: 1, util: 0, undid: null }, 31_000).directive;
  assert.equal(after.version, 1);
  assert.ok(after.seq > before.seq, 'I4: numbers continue above everything sent before the crash');
});
test('I5: a control plane that has just started does not take "no load measured" for "no load"', () => {
  const c = new Controller({ policy: policy('full'), timing: TIMING, nodes, signer: key }, { save: () => {} }, firstControlDisk(signBundle(1, BASE, key)), 0);
  for (const n of nodes) c.handle({ node: n.node, cell: n.cell, version: 1, previous: 1, phase: 'settled', attempt: 1, seq: 0, replaced: [], health: 'ok', up: true, received: 10, util: 0.1, undid: null }, 100);
  const change = signBundle(2, { ...BASE, drain: ['a'] }, key);
  assert.equal(c.submit(change, 'normal', 200).status, 'queued');
  c.observeCells(new Map([['c0', { ratio: 1, received: 50 }], ['c1', { ratio: 1, received: 50 }]]));
  c.tick(300);
  assert.equal(c.status().rollout!.status, 'refused');
});
test('an urgent fix is not blamed for the trouble it cures', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const r = simulate({ policy: policy('full'), scenario: { ...scenario('fix'), faults: [{ kind: 'attack', from: 0, to: 1e12 }] }, seed, cells: 5, perCell: 8, loss: 0.02, until: 120_000 });
    assert.equal(r.final, 'done', `seed ${seed}: ${r.why}`);
  }
});
test('random faults, crashes and changes break no promise', () => {
  for (let seed = 1; seed <= 30; seed++) assert.deepEqual(chaos(seed).broken, [], `seed ${seed}`);
});
test('I8: a node that went back alone is asked again, once others show the version is fine', () => {
  const c = new Controller({ policy: policy('full'), timing: TIMING, nodes, signer: key }, { save: () => {} }, firstControlDisk(signBundle(1, BASE, key)), 0);
  const say = (node: string, version: number, seq: number, ago?: number) => c.handle({
    node, cell: 'c0', version, previous: 0, phase: 'settled', attempt: 1, seq, replaced: [], health: 'ok', up: true, received: 10, util: 0.1,
    undid: ago === undefined ? null : { version: 1, attempt: 1, why: 'my-turn', ago },
  }, 1000).directive;
  const first = new Map(nodes.map((n) => [n.node, say(n.node, 1, 0).seq]));
  assert.equal(say('n0', 0, first.get('n0')!, 1000).seq, first.get('n0'), 'too early: it may have been right');
  assert.ok(say('n0', 0, first.get('n0')!, 60_000).seq > first.get('n0')!);
});
test('one wave passes only on good reports, not on silence', () => {
  const r = simulate({ policy: policy('full'), scenario: scenario('cut-control'), seed: 3 });
  assert.equal(r.final, 'undone'); assert.equal(r.stranded, 0); assert.ok(r.reached <= 0.02);
});
test('the same seed gives the same run', () => {
  const go = () => simulate({ policy: policy('full'), scenario: scenario('expiry'), seed: 9 });
  assert.deepEqual(go(), go());
});
test('the failure is real: pushed to everybody, a change that cuts the path cannot be recalled', () => {
  const r = simulate({ policy: policy('push'), scenario: scenario('cut'), seed: 1 });
  assert.equal(r.restoreSeconds, null); assert.equal(r.stranded, 1);
});
test('I6, I7: if storing fails, neither the control plane nor a node believes what it could not store', () => {
  let full = false;
  const c = new Controller({ policy: policy('push'), timing: TIMING, nodes, signer: key }, { save: () => { if (full) throw new Error('disk full'); } }, firstControlDisk(signBundle(1, BASE, key)), 0);
  const before = c.disk;
  full = true;
  assert.throws(() => c.submit(signBundle(2, { ...BASE, rules: 70 }, key), 'normal', 100), /disk full/);
  assert.equal(c.disk, before);
  full = false;
  const applied: number[] = [];
  const a = new Agent({ node: 'n0', cell: 'c0', rule: 'timer', timing: TIMING, keys: { author: key, control: key } },
    { save: () => { if (full) throw new Error('disk full'); }, apply: (_s, v) => { applied.push(v); } }, firstDisk(signBundle(1, BASE, key)), 0);
  const body = { seq: 5, node: 'n0', version: 2, attempt: 2, mode: 'trial' as const };
  full = true;
  assert.throws(() => a.receive({ ...body, sig: key.sign(directiveBody(body)) }, signBundle(2, { ...BASE, rules: 70 }, key), 100), /disk full/);
  assert.equal(a.disk.version, 1);
  assert.deepEqual(applied, [1]);
});
test('a wave of nodes without traffic does not pass', () => {
  let disk: ControlDisk = firstControlDisk(signBundle(1, BASE, key));
  const c = new Controller({ policy: policy('canary-auto'), timing: TIMING, nodes, signer: key }, { save: (d) => { disk = d; } }, disk, 0);
  const say = (s: number, idle: (n: string) => boolean) => {
    for (const n of nodes) {
      const version = disk.rollout?.waves.slice(0, disk.rollout.wave + 1).flat().includes(n.node) ? 2 : 1;
      c.handle({ node: n.node, cell: n.cell, version, previous: 1, phase: 'trial', attempt: 2, seq: 0, replaced: [], health: idle(n.node) ? 'idle' : 'ok', up: true, received: idle(n.node) ? 0 : 10, util: 0.1, undid: null }, s * 1000);
    }
    c.tick(s * 1000);
  };
  for (let s = 1; s < 10; s++) say(s, (n) => n !== 'n7');
  c.submit(signBundle(2, { ...BASE, rules: 90 }, key), 'normal', 10_000);
  assert.deepEqual(disk.rollout!.waves[0], ['n7'], 'the first node is one with traffic');
  for (let s = 10; s < 100; s++) say(s, () => true);
  assert.equal(disk.rollout!.wave, 0);
  for (let s = 100; s < 160; s++) say(s, (n) => n !== 'n7');
  assert.equal(disk.rollout!.wave, 1, 'the first wave passed, and its good node does not speak for the second');
});

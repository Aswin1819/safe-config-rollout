import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent, firstDisk, type Disk } from '../../src/agent.ts';
import { BASE, directiveBody, ed25519, usable, type Bundle, type Directive, type Settings } from '../../src/config.ts';
import { signBundle } from '../../src/controller.ts';
import type { LocalRule } from '../../src/evidence.ts';
import { TIMING as t } from '../../src/timing.ts';

const author = ed25519(), control = ed25519(), stranger = ed25519();
const v1 = signBundle(1, BASE, author.signer), v2 = signBundle(2, { ...BASE, rules: 80 }, author.signer), v3 = signBundle(3, { ...BASE, rules: 90 }, author.signer);
const order = (seq: number, version: number, mode: Directive['mode'], attempt = 1, node = 'n', key = control): Directive => {
  const d = { seq, node, version, attempt, mode };
  return { ...d, sig: key.signer.sign(directiveBody(d)) };
};
function make(rule: LocalRule = 'timer', disk: Disk = firstDisk(v1), now = 0) {
  const seen: { saved: Disk[]; running: Settings | null; log: string[] } = { saved: [], running: null, log: [] };
  const a = new Agent({ node: 'n', cell: 'c', rule, timing: t, keys: { author: author.verifier, control: control.verifier } },
    { save: (d) => { seen.saved.push(d); seen.log.push('save'); }, apply: (s) => { seen.running = s; seen.log.push('apply'); } }, disk, now);
  return { a, seen };
}
const fine = { received: 10, served: 10, util: 0.1, up: true };

test('I1: refuses what the author or the control plane did not sign', () => {
  const { a, seen } = make();
  const forged: Bundle = { ...v2, settings: { ...v2.settings, egress: [] } };
  assert.equal(a.receive(order(1, 2, 'trial'), forged, 0), false);
  assert.equal(a.receive(order(1, 2, 'trial'), signBundle(2, v2.settings, stranger.signer), 0), false);
  assert.equal(a.receive(order(1, 2, 'trial', 1, 'n', stranger), v2, 0), false);
  assert.equal(a.receive(order(1, 2, 'trial', 1, 'other'), v2, 0), false, 'meant for another node');
  assert.equal(a.receive({ ...order(1, 2, 'trial'), mode: 'keep' }, v2, 0), false, 'altered after signing');
  assert.deepEqual(seen.running, v1.settings);
  assert.equal(a.receive(order(1, 2, 'trial'), v2, 0), true);
  assert.deepEqual(seen.running, v2.settings);
});
test('I4: an old directive replayed later changes nothing', () => {
  const { a } = make();
  const old = order(1, 2, 'trial');
  a.receive(old, v2, 0); a.receive(order(2, 1, 'keep'), null, 0);
  assert.equal(a.receive(old, v2, 1), false);
  assert.equal(a.disk.version, 1);
});
test('I7: the way back is on disk before the change is applied', () => {
  const { a, seen } = make();
  seen.log.length = 0;
  a.receive(order(1, 2, 'trial'), v2, 0);
  assert.deepEqual(seen.log, ['save', 'apply']);
  const d = seen.saved.at(-1)!;
  assert.equal(d.phase, 'trial'); assert.equal(d.previous, 1);
  assert.ok(d.bundles.some((b) => b.version === 1));
});
test('I7: restarting from any saved state gives the old version, or the new one still on trial', () => {
  const { a, seen } = make();
  a.receive(order(1, 2, 'trial'), v2, 0);
  for (const d of [firstDisk(v1), ...seen.saved]) {
    const again = make('timer', d, 1000);
    assert.ok(again.a.disk.version === 1 || again.a.disk.phase === 'trial');
  }
});
test('a second restart during one trial undoes it, and restarts do not extend the timer', () => {
  const { a } = make();
  a.receive(order(1, 2, 'trial'), v2, 0);
  const once = make('timer', a.disk, 20_000);
  assert.equal(once.a.disk.version, 2);
  assert.equal(make('timer', once.a.disk, 21_000).a.disk.undid?.why, 'crash-loop');
  once.a.tick(fine, [], t.lease - 1); assert.equal(once.a.disk.version, 2);
  once.a.tick(fine, [], t.lease); assert.equal(once.a.disk.version, 1);
});
test('an undone attempt is not taken again, a new attempt is', () => {
  const { a } = make();
  a.receive(order(1, 2, 'trial', 7), v2, 0);
  a.tick(fine, [], t.lease);
  a.receive(order(1, 2, 'trial', 7), v2, t.lease + 1); assert.equal(a.disk.version, 1);
  a.receive(order(2, 2, 'trial', 7), v2, t.lease + 2); assert.equal(a.disk.version, 1);
  a.receive(order(3, 2, 'trial', 8), v2, t.lease + 3); assert.equal(a.disk.version, 2);
});
test('I2: after acceptance, silence alone changes nothing under any rule', () => {
  for (const rule of ['timer', 'watchdog', 'compare'] as const) {
    const { a } = make(rule);
    a.receive(order(1, 2, 'trial'), v2, 0); a.receive(order(2, 2, 'keep'), null, 1);
    for (let s = 1; s < 1500; s++) a.tick(fine, [], s * 1000);
    assert.equal(a.disk.version, 2);
  }
});
test('sealing gives up the way back', () => {
  const { a } = make('watchdog');
  a.receive(order(1, 2, 'trial'), v2, 0); a.receive(order(2, 2, 'keep'), null, 1); assert.equal(a.disk.phase, 'probation');
  a.receive(order(3, 2, 'seal'), null, 2); assert.equal(a.disk.phase, 'settled'); assert.equal(a.disk.previous, 2);
  a.receive(order(4, 3, 'trial'), v3, 3); a.tick(fine, [], t.lease + 3);
  assert.equal(a.disk.version, 2, 'goes back one step, not two');
});
test('fallbacks replace only values known to be unusable', () => {
  const r = usable({ ...BASE, rules: 240, blockPrefix: '', egress: ['peers'], bodyBufferKb: 512 }, BASE);
  assert.deepEqual(r.replaced, ['rules', 'blockPrefix', 'egress']);
  assert.equal(r.settings.rules, BASE.rules); assert.equal(r.settings.blockPrefix, null); assert.deepEqual(r.settings.egress, BASE.egress);
  assert.equal(r.settings.bodyBufferKb, 512, 'nobody thought of this one');
});

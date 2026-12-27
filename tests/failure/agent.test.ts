// Attacks on one agent: forged and repeated messages, crashes between save and apply, clock jumps, changes on top of trials.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent, firstDisk, type Disk } from '../../src/agent.ts';
import { BASE, directiveBody, ed25519, type Bundle, type Directive, type Settings } from '../../src/config.ts';
import { signBundle } from '../../src/controller.ts';
import type { LocalRule, PeerView } from '../../src/evidence.ts';
import { TIMING as t } from '../../src/timing.ts';

const author = ed25519(), control = ed25519();
const v1 = signBundle(1, BASE, author.signer), v2 = signBundle(2, { ...BASE, rules: 80 }, author.signer), v3 = signBundle(3, { ...BASE, rules: 90 }, author.signer);
const order = (seq: number, version: number, mode: Directive['mode'], attempt = seq): Directive => {
  const d = { seq, node: 'n', version, attempt, mode };
  return { ...d, sig: control.signer.sign(directiveBody(d)) };
};
const fine = { received: 10, served: 10, util: 0.1, up: true };
/** A node whose process dies at the chosen save: before it reaches the disk, or right after. */
class Died extends Error {}
function node(rule: LocalRule, disk: Disk = firstDisk(v1), now = 0, die?: { at: number; stored: boolean }) {
  const s = { disk, running: null as Settings | null, saves: 0 };
  const env = {
    save: (d: Disk) => {
      s.saves++;
      if (die?.at === s.saves && !die.stored) throw new Died();
      s.disk = d;
      if (die?.at === s.saves) throw new Died();
    },
    apply: (x: Settings) => { s.running = x; },
  };
  const make = (at: number) => new Agent({ node: 'n', cell: 'c', rule, timing: t, keys: { author: author.verifier, control: control.verifier } }, env, s.disk, at);
  return { s, make, a: die ? null : make(now) };
}

test('I1: a stored version cannot be replaced by a forged bundle of the same number', () => {
  const { a, s } = node('compare');
  a!.receive(order(1, 2, 'trial'), v2, 0);
  const forged: Bundle = { version: 1, settings: { ...BASE, blockPrefix: '' }, sig: 'nonsense' };
  a!.receive(order(2, 1, 'keep'), forged, 1000);
  assert.notDeepEqual(s.running, forged.settings, 'runs settings nobody signed');
});
test('I1: a used signature does not make a different directive genuine', () => {
  const { a } = node('compare');
  const real = order(1, 2, 'trial');
  a!.receive(real, v2, 0);
  assert.equal(a!.receive({ ...real, seq: 999, mode: 'keep' }, null, 1000), false, 'altered copy accepted');
  assert.equal(a!.disk.phase, 'trial');
});
test('I3: repeating the last directive does not keep a trial alive without the control plane', { todo: 'known limit: an answer carries nothing that shows it is fresh' }, () => {
  const { a } = node('compare');
  const last = order(1, 2, 'trial');
  const others: PeerView[] = ['a', 'b'].map((n) => ({ node: n, version: 1, health: 'ok', hears: false, undid: null, undidFor: 0 }));
  a!.receive(last, v2, 0);
  for (let s = 1; s <= (t.holdCap + 60_000) / 1000; s++) { a!.receive(last, null, s * 1000); a!.tick(fine, others, s * 1000); }
  assert.equal(a!.disk.version, 1, 'still on trial after six minutes of replays');
});
test('I7: a change on top of an unaccepted trial still goes back to the last accepted version', () => {
  for (const mode of ['trial', 'keep'] as const) {
    const { a } = node('compare');
    a!.receive(order(1, 2, 'trial'), v2, 0);
    a!.receive(order(2, 3, mode), v3, 1000);
    assert.equal(a!.disk.previous, 1, `after "${mode}" the way back is version ${a!.disk.previous}, which was never accepted`);
  }
});
test('I7: after a stacked change is undone, the way back is not the undone change', () => {
  const { a } = node('compare');
  a!.receive(order(1, 2, 'trial'), v2, 0); a!.receive(order(2, 3, 'trial'), v3, 1000); a!.receive(order(3, 1, 'keep'), v1, 2000);
  assert.deepEqual([a!.disk.version, a!.disk.previous], [1, 1]);
  // Now any trouble while alone brings the undone change back.
});
test('a crash at any save, stored or not, leaves an accepted version or a trial with a way back', () => {
  // trial, keep, next trial, silence until it is undone
  const life = (a: Agent) => {
    a.receive(order(1, 2, 'trial'), v2, 0); a.receive(order(2, 2, 'keep'), null, 1000); a.receive(order(3, 3, 'trial'), v3, 2000);
    for (let n = 3; n < 40; n++) a.tick(fine, [], n * 1000);
  };
  const normal = node('compare'); life(normal.a!);
  assert.equal(normal.s.disk.version, 2);
  assert.ok(normal.s.saves >= 4);
  for (let at = 1; at <= normal.s.saves; at++) for (const stored of [true, false]) {
    const x = node('compare', firstDisk(v1), 0, { at, stored });
    assert.throws(() => life(x.make(0)), Died);
    const back = node('compare', x.s.disk, 41_000), d = back.a!.disk;
    const signed = [v1, v2, v3].find((b) => b.version === d.version)!;
    assert.deepEqual(back.s.running, signed.settings);
    assert.ok(d.bundles.some((b) => b.version === d.previous));
    assert.ok(d.version !== 3 || d.phase === 'trial', `save ${at}: version 3 without a trial`);
    // Whatever was left behind, silence ends it, and a current directive repairs it.
    for (let n = 41; n < 120; n++) back.a!.tick(fine, [], n * 1000);
    assert.notEqual(back.a!.disk.version, 3);
    back.a!.receive(order(9, 2, 'keep'), v2, 121_000);
    assert.equal(back.a!.disk.version, 2);
  }
});
test('I2, I4: a clock jump either way does not undo an accepted version or let an old directive in', () => {
  for (const jump of [3_600_000, -3_600_000]) {
    const { a } = node('compare', firstDisk(v1), 1e8);
    a!.receive(order(1, 2, 'trial'), v2, 1e8); a!.receive(order(2, 2, 'keep'), null, 1e8 + 1000);
    for (let n = 0; n < 600; n++) a!.tick(fine, [], 1e8 + jump + n * 1000);
    assert.equal(a!.disk.version, 2);
    assert.equal(a!.receive(order(1, 2, 'trial'), v2, 1e8 + jump), false);
  }
});

// The random histories of src/chaos.ts again, with what the simulator leaves out: messages that arrive late, twice and in
// the wrong order. Also with other policies and other seeds. The promises checked are those of src/chaos.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Directive, Bundle } from '../../src/config.ts';
import type { Report } from '../../src/agent.ts';
import { chaos } from '../../src/chaos.ts';
import { Controller } from '../../src/controller.ts';
import { POLICIES, policy } from '../../src/policy.ts';
import { rng } from '../../src/rng.ts';
import { Fleet } from '../../src/sim.ts';

/** Histories per policy. Set CHAOS_COUNT for a longer search. */
const COUNT = Number(process.env.CHAOS_COUNT ?? 10);
const failures = (key: string, from: number, count: number): string[] => Array.from({ length: count }, (_, i) => chaos(from + i, policy(key))).filter((r) => r.broken.length > 0).map((r) => `${key} seed ${r.seed}: ${r.broken.join('; ')}`);

test('random histories hold for every policy with waves and a local rule', () => {
  assert.deepEqual(POLICIES.filter((p) => p.local !== 'none').flatMap((p) => failures(p.key, 40_001, COUNT)), []);
});

/** Late, repeated and reordered messages in both directions, until `calm`. Returns a function that restores the normal network. */
function messy(maxDelay: number, calm: number): () => void {
  const handle = Controller.prototype.handle, step = Fleet.prototype.step;
  type Reply = { directive: Directive; bundle: Bundle | null };
  let random = rng(1), reports: { at: number; r: Report }[] = [], replies: { at: number; x: Reply }[] = [];
  const lost: Reply = { directive: { seq: -1, node: '', version: 0, attempt: 0, mode: 'keep', sig: '' }, bundle: null };
  Fleet.prototype.step = function (now, reachable) {
    if (now === 1000) { random = rng(this.o.seed); reports = []; replies = []; }
    const c = this.controller;
    // Whatever is due reaches whichever control plane process is alive now, even if it was sent to an earlier one.
    if (c) for (const m of reports.filter((x) => x.at <= now)) replies.push({ at: now + random() * maxDelay, x: handle.call(c, m.r, now) });
    if (c) reports = reports.filter((x) => x.at > now);
    for (const m of replies.filter((x) => x.at <= now)) {
      const n = this.nodes.find((x) => x.info.node === m.x.directive.node)!;
      if (n.app.reach('control', now) && !this.cutCells.has(n.info.cell)) n.agent.receive(m.x.directive, m.x.bundle, now);
    }
    replies = replies.filter((x) => x.at > now);
    step.call(this, now, reachable);
  };
  Controller.prototype.handle = function (r, now) {
    if (now >= calm) return handle.call(this, r, now);
    for (let copies = random() < 0.2 ? 2 : 1; copies > 0; copies--) reports.push({ at: now + random() * maxDelay, r });
    return lost;
  };
  return () => { Controller.prototype.handle = handle; Fleet.prototype.step = step; };
}
test('random histories hold when messages are late, repeated and out of order', () => {
  const restore = messy(3000, 600_000);
  try { assert.deepEqual(['full', 'cells-watchdog'].flatMap((k) => failures(k, 50_001, COUNT * 2)), []); } finally { restore(); }
});

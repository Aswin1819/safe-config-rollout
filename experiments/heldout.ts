// Situations the design was not built around, and cheap variations of the simple policies.
// Usage: node experiments/heldout.ts            ten held-out situations, writes results/heldout.json
//        node experiments/heldout.ts fairness   the published situations with changed baselines, prints only
import { writeFileSync } from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { signBundle } from '../src/controller.ts';
import { spread } from '../src/config.ts';
import { policy, type Policy } from '../src/policy.ts';
import { BASE, RELEASE_AT, SCENARIOS, type Scenario } from '../src/scenarios.ts';
import { simulate, type Fleet, type Outcome, type SimNode, type SimOptions } from '../src/sim.ts';
import { TIMING, type Timing } from '../src/timing.ts';
import { row, tuned, type Row } from './sims.ts';

// PREDICTIONS, written before anything here was run. "Winner" = fewest outage seconds among the five policies.
//  half-errors    tie             two canaries may miss it, but the rest of the first cell shows it to everybody
//  flap           cells-watchdog  12 s of trouble is too short for the comparing nodes to take many turns
//  peers-cut      cells-watchdog  (or a tie) comparison has nobody to ask, so it is a timer again
//  control-flap   full            it holds while everybody is silent; timers of 60 s run out in each 75 s outage
//  loss           tie             nobody's local rule should fire
//  dependency-now tie             everybody pauses, nobody undoes
//  shared-late    cells-watchdog  the first nodes to go back do not get better, so "full" concludes the change is innocent
//  small-late     cells-watchdog  8 nodes take turns over 120 s, so the first try comes late
//  costly-fix     cells-watchdog  the capacity forecast (90%) rejects a fix that needs 93%
//  swap           cells-watchdog  every mix of the two versions is unsafe, so "full" never starts the second change
type Hook = (f: Fleet, now: number) => { reachable?: boolean } | void;
export interface Held extends Scenario { prediction: string; options?: Pick<SimOptions, 'cells' | 'perCell' | 'loss' | 'load'>; hook?: () => Hook }

const S = 1000;
const set = (c: Partial<typeof BASE>): Scenario['change'] => (s) => ({ ...s, ...c });
const FIX_LOAD = { attackFilter: true };
const attack = { kind: 'attack', from: 0, to: 1e12 } as const;
const on2 = (n: SimNode): boolean => n.disk.version === 2;
/** Replaces parts of a node's behaviour once, keeping the original for everything else. */
function patch(f: Fleet, seen: WeakSet<SimNode>, how: (n: SimNode, q: SimNode['app']['quality'], r: SimNode['app']['reach']) => void): void {
  for (const n of f.nodes) if (!seen.has(n)) { seen.add(n); how(n, n.app.quality.bind(n.app), n.app.reach.bind(n.app)); }
}

export const HELDOUT: Held[] = [
  { key: 'half-errors', name: '10% errors, only on nodes of uplink group b', group: 'harmful', prediction: 'tie', change: set({ rules: 81 }),
    hook: () => { const seen = new WeakSet<SimNode>(); return (f) => patch(f, seen, (n, q) => { n.app.quality = (now, w) => q(now, w) * (on2(n) && n.info.uplink === 'b' ? 0.9 : 1); }); } },
  { key: 'flap', name: 'From 200 s after loading: cut off 12 s, fine 30 s, repeating', group: 'harmful', prediction: 'cells-watchdog', change: set({ rules: 82 }),
    hook: () => {
      const seen = new WeakSet<SimNode>(), loaded = new Map<SimNode, number>();
      return (f, now) => {
        for (const n of f.nodes) { if (!on2(n)) loaded.delete(n); else if (!loaded.has(n)) loaded.set(n, now); }
        patch(f, seen, (n, _q, r) => {
          n.app.reach = (d, at) => { const since = at - (loaded.get(n) ?? at) - 200 * S; return d !== 'peers' && since >= 0 && since % (42 * S) < 12 * S ? false : r(d, at); };
        });
      };
    } },
  { key: 'peers-cut', name: 'Urgent fix, control plane down 4 min, peers unreachable too', group: 'good', prediction: 'cells-watchdog', change: set(FIX_LOAD), lane: 'emergency',
    faults: [attack, { kind: 'control-down-at-wave', wave: 1, lasts: 240 * S }],
    hook: () => { const seen = new WeakSet<SimNode>(); return (f) => patch(f, seen, (n, _q, r) => { n.app.reach = (d, at) => d !== 'peers' && r(d, at); }); } },
  { key: 'control-flap', name: 'Urgent fix, control plane down 75 s, up 10 s, four times', group: 'good', prediction: 'full', change: set(FIX_LOAD), lane: 'emergency',
    faults: [attack, ...[0, 1, 2, 3].map((i) => ({ kind: 'control-down', from: (37 + i * 85) * S, to: (112 + i * 85) * S }) as const)] },
  { key: 'loss', name: 'Good change, 30% of messages lost each way', group: 'good', prediction: 'tie', change: set({ rules: 80 }), options: { loss: 0.3 } },
  { key: 'dependency-now', name: 'Good change, unrelated 1 min outage in the very second the third wave lands', group: 'good', prediction: 'tie', change: set({ rules: 80 }),
    hook: () => { let at: number | null = null; return (f, now) => { if ((f.controlDisk.rollout?.wave ?? 0) >= 2) at ??= now; if (at !== null && now < at + 60 * S) f.world.dependencyDown = true; }; } },
  { key: 'shared-late', name: 'Changed nodes wear out something shared; users and control path fail for everybody', group: 'harmful', prediction: 'cells-watchdog', change: set({ rules: 84 }),
    hook: () => {
      // Breaks 60 s after more than half the fleet has the change, and works again as soon as less than half has it.
      let since: number | null = null;
      return (f, now) => {
        const many = f.nodes.filter(on2).length * 2 > f.nodes.length;
        since = many ? since ?? now : null;
        if (since === null || now < since + 60 * S) return;
        f.world.dependencyDown = true;
        return { reachable: false };
      };
    } },
  { key: 'small-late', name: 'Eight nodes, all cut off at once after acceptance', group: 'harmful', prediction: 'cells-watchdog', options: { cells: 2, perCell: 4 }, change: (s, now) => ({ ...s, certNotAfter: now + 240 * S }) },
  { key: 'costly-fix', name: 'Urgent fix that needs 93% of capacity, and fits', group: 'good', prediction: 'cells-watchdog', options: { load: 0.62 }, lane: 'emergency', faults: [attack], change: set({ ...FIX_LOAD, inspectDepth: 2 }) },
  { key: 'swap', name: 'Maintenance on uplink group a, then on group b instead', group: 'good', prediction: 'cells-watchdog', change: set({ drain: ['a'] }),
    hook: () => {
      let sent = false;
      return (f, now) => {
        if (sent || now < RELEASE_AT + 200 * S || !f.controller) return;
        try { f.controller.submit(signBundle(3, { ...BASE, drain: ['b'] }, f.key), 'normal', now); sent = true; } catch { /* first one still in progress */ }
      };
    } },
];

/** Changes to a baseline that need no new mechanism. */
export interface Variant {
  label: string; policy: string; change?: Partial<Policy>; timing?: Partial<Timing>;
  /** Sick and cut off for this long before the watchdog may act, plus a share of `random` that differs per node. */
  wait?: number; random?: number;
}
interface HeldJob extends Variant { scenario: string; seed: number; withhold?: boolean }

function run(j: HeldJob): Outcome {
  const scenario = [...HELDOUT, ...SCENARIOS].find((s) => s.key === j.scenario) as Held;
  const hook = scenario.hook?.();
  const both = new Map<SimNode, number>();
  const patience: Hook = (f, now) => {
    for (const n of f.nodes) {
      if (n.agent.health !== 'sick' || n.agent.hears(now)) both.delete(n); else if (!both.has(n)) both.set(n, now);
      const waited = now - (both.get(n) ?? now) >= (j.wait ?? 0) + (j.random ?? 0) * spread(`${n.info.node}/wait`);
      // Until then the node behaves as with the plain timer.
      (n.agent as unknown as { o: { rule: string } }).o.rule = both.has(n) && waited ? 'watchdog' : 'timer';
    }
  };
  const slow = j.wait !== undefined || j.random !== undefined;
  let hooked = false;
  const t = tuned(j.policy);
  return simulate({
    policy: { ...policy(j.policy), ...t.change, ...j.change }, scenario, seed: j.seed, timing: { ...TIMING, ...t.timing, ...j.timing }, ...scenario.options, ...(j.withhold ? { withhold: true } : {}),
    // The simulator offers a look after each second. The first look, long before the release, puts our own faults in front of every later second.
    inspect: (f) => {
      if (hooked) return;
      hooked = true;
      const step = f.step.bind(f);
      f.step = (now, reachable) => { const h = hook?.(f, now); if (slow) patience(f, now); step(now, reachable && h?.reachable !== false); };
    },
  });
}
if (!isMainThread && workerData?.heldout) {
  parentPort!.on('message', (m: { i: number; job: HeldJob } | null) => { if (m === null) process.exit(0); parentPort!.postMessage({ i: m.i, out: run(m.job) }); });
}
function runAll(jobs: HeldJob[]): Promise<Outcome[]> {
  return new Promise((done, fail) => {
    const out: Outcome[] = new Array(jobs.length);
    let next = 0, finished = 0;
    for (let k = 0; k < Math.min(6, jobs.length); k++) {
      const w = new Worker(new URL(import.meta.url), { workerData: { heldout: true } });
      const give = () => { w.postMessage(next < jobs.length ? { i: next, job: jobs[next++] } : null); };
      w.on('message', (m: { i: number; out: Outcome }) => { out[m.i] = m.out; if (++finished === jobs.length) done(out); give(); });
      w.on('error', fail);
      give();
    }
  });
}

const SEEDS = Array.from({ length: 10 }, (_, i) => 301 + i);
const COMPARED = ['canary-auto', 'canary-timer', 'cells-timer', 'cells-watchdog', 'full'];
const group = (o: Outcome[], n: number): Row[] => Array.from({ length: o.length / n }, (_, i) => row(o.slice(i * n, (i + 1) * n)));

async function heldout(): Promise<void> {
  const jobs = [
    ...HELDOUT.flatMap((s) => SEEDS.map((seed) => ({ label: '', policy: 'push', scenario: s.key, seed, withhold: true }))),
    ...HELDOUT.flatMap((s) => COMPARED.flatMap((p) => SEEDS.map((seed) => ({ label: '', policy: p, scenario: s.key, seed })))),
  ];
  const all = group(await runAll(jobs), SEEDS.length);
  const about = (r: Row) => { const s = HELDOUT.find((x) => x.key === r.scenario)!; return { ...r, name: s.name, group: s.group, prediction: s.prediction }; };
  const withheld = all.slice(0, HELDOUT.length).map(about), rows = all.slice(HELDOUT.length).map(about);
  writeFileSync('results/heldout.json', JSON.stringify({ date: new Date().toISOString().slice(0, 10), seeds: SEEDS, windowSeconds: 700, withheld, rows },
    (_k, v) => typeof v === 'number' ? Math.round(v * 1000) / 1000 : v, 1));
  for (const s of HELDOUT) {
    const mine = rows.filter((r) => r.scenario === s.key), best = Math.min(...mine.map((r) => r.outage));
    const winners = mine.filter((r) => r.outage <= best * 1.05 + 1).map((r) => r.policy);
    console.log(`\n${s.key} (${s.group}): ${s.name}\n  predicted ${s.prediction}, best: ${winners.join(', ')}; without the change ${withheld.find((r) => r.scenario === s.key)!.outage.toFixed(1)}`);
    for (const r of mine) {
      console.log(' ', r.policy.padEnd(15), r.outage.toFixed(1).padStart(6), `[${r.outageMin.toFixed(1)}-${r.outageMax.toFixed(1)}]`.padEnd(15), 'cells', r.worstCells.toFixed(2), 'restore', r.restore, `never ${r.neverRestored}`,
        'delivered', r.delivered, `(${r.deliveredRuns})`, 'undos', r.localUndos.toFixed(1), 'stranded', r.stranded.toFixed(2), 'split', r.split, JSON.stringify(r.finals));
    }
  }
}

const W = 'cells-watchdog';
const VARIANTS: Variant[] = [
  { label: 'watchdog as published', policy: W },
  ...[120, 300].map((s) => ({ label: `watchdog, timer ${s} s`, policy: W, timing: { lease: s * S } })),
  { label: 'watchdog, no timer', policy: W, timing: { lease: 1e12 } },
  { label: 'watchdog, timer 300 s, sick+cut off 30 s', policy: W, timing: { lease: 300 * S }, wait: 30 * S },
  { label: 'watchdog, timer 300 s, sick+cut off 130 s', policy: W, timing: { lease: 300 * S }, wait: 130 * S },
  { label: 'watchdog, timer 300 s, random 0-120 s', policy: W, timing: { lease: 300 * S }, random: 120 * S },
  { label: 'watchdog, timer 300 s, + forecast + mixture', policy: W, timing: { lease: 300 * S }, change: { headroom: true, mixture: true } },
  { label: 'same, sick+cut off 130 s', policy: W, timing: { lease: 300 * S }, wait: 130 * S, change: { headroom: true, mixture: true } },
  { label: 'full as published', policy: 'full' },
];
async function fairness(): Promise<void> {
  const seeds = SEEDS.slice(0, 3), list = [...SCENARIOS, ...HELDOUT];
  const r = group(await runAll(VARIANTS.flatMap((v) => list.flatMap((s) => seeds.map((seed) => ({ ...v, scenario: s.key, seed }))))), seeds.length);
  const at = (v: number, s: number) => r[v * list.length + s]!;
  VARIANTS.forEach((v, i) => console.log(String.fromCharCode(65 + i), v.label));
  console.log(''.padEnd(18), VARIANTS.map((_, i) => String.fromCharCode(65 + i).padStart(7)).join(''));
  const line = (name: string, f: (v: number) => number) => console.log(name.padEnd(18), VARIANTS.map((_, v) => f(v).toFixed(1).padStart(7)).join(''));
  list.forEach((s, k) => line(s.key, (v) => at(v, k).outage));
  const total = (from: number, to: number, f: (x: Row) => number) => (v: number) => list.slice(from, to).reduce((a, _, k) => a + f(at(v, from + k)), 0);
  line('SUM published 20', total(0, SCENARIOS.length, (x) => x.outage));
  line('  +0.1 control', total(0, SCENARIOS.length, (x) => x.outage + 0.1 * x.controlLost));
  line('SUM held-out 10', total(SCENARIOS.length, list.length, (x) => x.outage));
}
if (isMainThread && process.argv[1]?.endsWith('heldout.ts')) await (process.argv[2] === 'fairness' ? fairness() : heldout());

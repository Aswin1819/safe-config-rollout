// Random faults, random crashes and random changes against a small simulated fleet, checking the promises in docs/design.md
// after every second. Used by the tests and by `node experiments/sims.ts chaos`.
import { BASE, type Settings } from './config.ts';
import { signBundle } from './controller.ts';
import type { Disk } from './agent.ts';
import { POLICIES, type Policy } from './policy.ts';
import { rng } from './rng.ts';
import { scenario } from './scenarios.ts';
import { Fleet } from './sim.ts';
import { TIMING, type Timing } from './timing.ts';

const CHANGES: Partial<Settings>[] = [
  { rules: 80 }, { rules: 240 }, { blockPrefix: '' }, { egress: ['peers'] }, { egress: [] }, { egress: ['origin', 'peers'] },
  { inspectDepth: 5 }, { drain: ['b'] }, { drain: ['a'] }, { bodyBufferKb: 512 }, { attackFilter: true },
];
const FAST: Timing = { ...TIMING, bake: 10_000, lease: 15_000, holdCap: 60_000, turns: 20_000, probation: 200_000, human: 60_000 };
const QUIET = 420;

export interface ChaosResult { seed: number; broken: string[]; submitted: number; localUndos: number; restarts: number }

export function chaos(seed: number, policy: Policy = POLICIES.at(-1)!): ChaosResult {
  const random = rng(seed * 7919);
  const f = new Fleet({ policy, scenario: scenario('good'), seed, cells: 4, perCell: 6, timing: FAST, loss: 0.02 });
  const broken = new Set<string>();
  let submitted = 0, restarts = 0, version = 1;
  const stormEnd = 600, end = stormEnd + QUIET;
  let controlBack = 0, partitionEnd = 0, dependencyEnd = 0, lastSick = -99;
  const highest = new Map<string, number>();
  const trialSince = new Map<string, number>();
  const failedAttempts = new Set<number>();
  const known = new Map<number, Settings>([[1, BASE]]);

  for (let s = 1; s <= end; s++) {
    const now = s * 1000, storm = s < stormEnd;
    f.now = now;
    if (storm && f.controller && random() < 0.006) { f.controller = null; controlBack = s + 3 + Math.floor(random() * 90); restarts++; }
    if (!f.controller && (s >= controlBack || !storm)) f.controller = f.startController(now);
    if (storm && random() < 0.006) { partitionEnd = s + 5 + random() * 90; f.cutCells.clear(); for (const c of f.cellNames) if (random() < 0.5) f.cutCells.add(c); }
    if (s > partitionEnd || !storm) f.cutCells.clear();
    if (storm && random() < 0.004) dependencyEnd = s + random() * 60;
    f.world.dependencyDown = storm && s < dependencyEnd;
    if (storm && f.controller && s > 15 && random() < 0.05) {
      const settings = { ...BASE, ...CHANGES[Math.floor(random() * CHANGES.length)] };
      try {
        f.controller.submit(signBundle(version + 1, settings, f.key), random() < 0.2 ? 'emergency' : 'normal', now);
        version++; submitted++; known.set(version, settings);
      } catch { /* one at a time: refused while another is in progress */ }
    }
    const before = new Map(f.nodes.map((n) => [n.info.node, { version: n.disk.version, phase: n.disk.phase, healthy: n.agent.health === 'ok' }]));
    f.step(now, true);

    // An agent process dies now and then and starts again from its disk.
    if (f.nodes.some((n) => n.agent.health === 'sick')) lastSick = s;
    if (storm) for (const n of f.nodes) if (random() < 0.0005) { restarts++; f.startAgent(n, now); }

    const r = f.controlDisk.rollout;
    if (r?.status === 'undone' || r?.status === 'refused') failedAttempts.add(r.attempt);
    // I6: a refused or undone attempt is never started again.
    if (r?.status === 'running' && failedAttempts.has(r.attempt)) broken.add('I6 a failed attempt was resumed');
    for (const n of f.nodes) {
      const d: Disk = n.disk, id = n.info.node, b = before.get(id)!;
      // I1: only author-signed versions run.
      if (!known.has(d.version) || JSON.stringify(n.app.settings) !== JSON.stringify(known.get(d.version))) broken.add('I1 a node runs something nobody signed');
      // I4: directive numbers never go back.
      if (d.seq < (highest.get(id) ?? 0)) broken.add('I4 a directive number went back');
      highest.set(id, d.seq);
      // I2: an accepted, healthy node is never changed by silence alone.
      const undidNow = d.undid?.at === now;
      if (undidNow && b.phase !== 'trial' && b.healthy && n.agent.health === 'ok') broken.add('I2 a healthy accepted node undid a change');
      // I3: no trial outlives its limits without the control plane.
      if (d.phase !== 'trial') trialSince.delete(id);
      else if (f.controller && n.app.reach('control', now) && !f.cutCells.has(n.info.cell)) trialSince.set(id, s);
      else if (policy.local !== 'none' && !(n.agent.health === 'ok' && s - lastSick < 15) && s - (trialSince.get(id) ?? trialSince.set(id, s).get(id)!) > (FAST.holdCap + 2 * FAST.silence) / 1000) broken.add('I3 a trial outlived its limit');
      // The way back is always stored.
      if (!d.bundles.some((x) => x.version === d.previous)) broken.add('I7 no way back on disk');
    }
    // I5: with the mixture rule, no undo can leave a cell without the capacity it needs.
    if (policy.mixture && r?.status === 'running') {
      // Counted here from the nodes' own disks, without using the code that is being checked.
      for (const c of f.cellNames) {
        const sure = f.nodes.filter((n) => n.info.cell === c && !n.outOfService && [n.disk.version, ...(n.disk.phase === 'settled' ? [] : [n.disk.previous])]
          .every((v) => !known.get(v)!.drain.includes(n.info.uplink)));
        // Six nodes at 40% load need the capacity of 2.4.
        if (sure.length < 3) broken.add('I5 an undo could overload a cell');
      }
    }
  }
  // I8: once faults end, everybody runs the accepted version.
  const versions = new Set(f.nodes.map((n) => n.disk.version));
  const stuck = f.nodes.filter((n) => !n.app.reach('control', end * 1000)).length;
  if (versions.size !== 1 || !versions.has(f.controlDisk.accepted)) {
    if (stuck === 0 || policy.local !== 'none') broken.add(`I8 split versions at the end: ${[...versions].join(' ')}, accepted ${f.controlDisk.accepted}`);
  }
  return { seed, broken: [...broken], submitted, localUndos: f.localUndos, restarts };
}

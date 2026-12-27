// A whole fleet in one process with a simulated clock. The agent and controller code is the real code.
import { Agent, WELL, firstDisk, type Disk, type Sample } from './agent.ts';
import { App, NODE_CAPACITY, type World } from './app.ts';
import { BASE, cheapSigner, type Settings } from './config.ts';
import { Controller, firstControlDisk, signBundle, type CellSeen, type ControlDisk } from './controller.ts';
import type { PeerView } from './evidence.ts';
import type { NodeInfo } from './fleet.ts';
import type { Policy } from './policy.ts';
import { rng } from './rng.ts';
import { RELEASE_AT, type Scenario } from './scenarios.ts';
import { TIMING, type Timing } from './timing.ts';

export interface SimOptions {
  policy: Policy; scenario: Scenario; seed: number;
  cells?: number; perCell?: number; timing?: Timing; until?: number; load?: number; loss?: number; peersAsked?: number;
  /** Shares of the fleet and time taken by each sample of the timeline. */
  timeline?: boolean;
  inspect?: (f: Fleet, now: number) => void;
}
export interface Outcome {
  policy: string; scenario: string; seed: number;
  /** Share of all user requests that failed between the release and the end of the run, including those that outside faults caused by themselves. */
  failedShare: number;
  /** Requests failed, expressed as seconds of a total fleet outage. */
  outageSeconds: number;
  /** Most cells below 95% at one moment, as a share of all cells. */
  worstCells: number;
  /** Largest share of nodes running the change at one moment. */
  reached: number;
  /** First moment after which every cell stays at 95% or better, counted from the first bad moment. null = not by the end. 0 = never bad. */
  restoreSeconds: number | null;
  /** Seconds from release until every reachable node runs the change and it is accepted. null = never. */
  deliveredSeconds: number | null;
  /** Nodes that undid the change by themselves. */
  localUndos: number;
  /** Seconds in which the control plane process ran but the change kept it out of reach. */
  controlLostSeconds: number;
  /** Share of nodes that can no longer be reached at the end because of the change. */
  stranded: number;
  undoReasons: Record<string, number>;
  final: string; why: string;
  /** Different versions running at the end. */
  versionsAtEnd: number;
  timeline?: { t: number; ok: number; changed: number }[];
}
export type Plan = SimOptions & { withhold?: boolean };
const TICK = 1000;

export interface SimNode { info: NodeInfo; app: App; agent: Agent; disk: Disk; outOfService: boolean; restartAt: number }

export class Fleet {
  readonly nodes: SimNode[] = [];
  controller: Controller | null;
  controlDisk: ControlDisk;
  readonly world: World = { attack: false, dependencyDown: false };
  readonly cutCells = new Set<string>();
  readonly o: Required<Omit<SimOptions, 'timeline' | 'inspect'>>;
  readonly random: () => number;
  readonly key = cheapSigner('k');
  readonly cellNames: string[];
  readonly infos: NodeInfo[];
  private readonly members = new Map<string, SimNode[]>();
  localUndos = 0;
  undoReasons: Record<string, number> = {};
  totals = { asked: 0, ok: 0 };
  cellRatio = new Map<string, number>();

  constructor(opt: SimOptions) {
    this.o = { cells: 10, perCell: 20, timing: TIMING, until: 720_000, load: 0.4, loss: 0.005, peersAsked: 4, ...opt };
    this.random = rng(opt.seed);
    this.cellNames = Array.from({ length: this.o.cells }, (_, i) => `c${i}`);
    this.infos = this.cellNames.flatMap((cell) => Array.from({ length: this.o.perCell }, (_, i) => ({ node: `${cell}n${i}`, cell, uplink: i % 2 ? 'b' : 'a' })));
    const first = signBundle(1, BASE, this.key);
    this.controlDisk = firstControlDisk(first);
    this.controller = this.startController(0);
    for (const info of this.infos) {
      const app = new App(90 * (0.8 + this.random() * 0.4));
      const n = { info, app, disk: firstDisk(first), outOfService: !!opt.scenario.uplinkAOut && info.uplink === 'a' && Number(info.cell.slice(1)) % 2 === 0, restartAt: 0 } as SimNode;
      this.nodes.push(n);
      this.members.set(info.cell, [...(this.members.get(info.cell) ?? []), n]);
      this.startAgent(n, 0);
    }
  }
  startController(now: number): Controller {
    return new Controller({ policy: this.o.policy, timing: this.o.timing, nodes: this.infos, signer: this.key },
      { save: (d) => { this.controlDisk = d; } }, this.controlDisk, now);
  }
  startAgent(n: SimNode, now: number): void {
    n.agent = new Agent({ node: n.info.node, cell: n.info.cell, rule: this.o.policy.local, fallback: this.o.policy.fallback ?? false, timing: this.o.timing, keys: { author: this.key, control: this.key } }, {
      save: (d) => {
        if (d.undid && d.undid !== n.disk.undid) { this.localUndos++; this.undoReasons[d.undid.why] = (this.undoReasons[d.undid.why] ?? 0) + 1; }
        n.disk = d;
      },
      apply: (s) => { n.app.load(s, this.now); },
    }, n.disk, now);
  }
  now = 0;

  /** Splits each cell's users over the nodes in service, in proportion to what each can do (least-loaded balancing). */
  traffic(now: number): Map<string, Sample> {
    const out = new Map<string, Sample>();
    const seen = new Map<string, CellSeen>();
    for (const cell of this.cellNames) {
      const members = this.members.get(cell)!;
      const asked = this.o.perCell * NODE_CAPACITY * this.o.load * (0.97 + this.random() * 0.06);
      const serves = (n: SimNode) => n.app.up && !n.outOfService && !n.app.settings!.drain.includes(n.info.uplink);
      const serving = members.filter(serves);
      const capacity = serving.reduce((a, n) => a + n.app.capacity(), 0);
      let ok = 0;
      for (const n of members) {
        if (!serves(n)) { out.set(n.info.node, { received: 0, served: 0, util: 0, up: n.app.up }); continue; }
        const received = asked * n.app.capacity() / capacity;
        const util = received / n.app.capacity();
        const served = received * Math.min(1, 1 / util) * n.app.quality(now, this.world);
        ok += served;
        out.set(n.info.node, { received, served, util: Math.min(util, 2), up: true });
      }
      this.totals.asked += asked; this.totals.ok += ok;
      seen.set(cell, { ratio: ok / asked, received: asked });
      this.cellRatio.set(cell, ok / asked);
    }
    this.controller?.observeCells(seen);
    return out;
  }

  /** One second of everybody's life. */
  step(now: number, controlReachable: boolean): void {
    this.now = now;
    const samples = this.traffic(now);
    const views = new Map<string, PeerView>();
    for (const n of this.nodes) if (n.app.reach('peers', now)) views.set(n.info.node, n.agent.view(now));
    for (const n of this.nodes) {
      if (!n.app.up && now >= n.restartAt) { n.restartAt = now + 2000; n.app.load(n.app.settings!, now); }
      const c = this.controller;
      if (c && controlReachable && n.app.reach('control', now) && !this.cutCells.has(n.info.cell) && this.random() >= this.o.loss) {
        const { directive, bundle } = c.handle(n.agent.report(now), now);
        if (this.random() >= this.o.loss) n.agent.receive(directive, bundle, now);
      }
      const peers: PeerView[] = [];
      if (views.has(n.info.node)) {
        for (let i = 0; i < this.o.peersAsked; i++) {
          const p = views.get(this.nodes[Math.floor(this.random() * this.nodes.length)]!.info.node);
          if (p && this.random() >= this.o.loss) peers.push(p);
        }
      }
      n.agent.tick(samples.get(n.info.node)!, peers, now);
    }
    this.controller?.tick(now);
  }
}

/** With `withhold` the change is never released: what the outside faults do by themselves. */
export function simulate(opt: Plan): Outcome {
  const f = new Fleet(opt);
  const { until } = f.o;
  const faults = opt.scenario.faults ?? [];
  const timeline: NonNullable<Outcome['timeline']> = [];
  let base = { asked: 0, ok: 0 };
  let firstBad: number | null = null, lastBad = 0, worst = 0, reached = 0, delivered: number | null = null, controlLost = 0;
  const waveAt = new Map<number, number>();
  const settings: Settings = opt.scenario.change(BASE, RELEASE_AT);

  for (let now = TICK; now <= until; now += TICK) {
    if (now === RELEASE_AT) { base = { ...f.totals }; if (!opt.withhold) f.controller!.submit(signBundle(2, settings, f.key), opt.scenario.lane ?? 'normal', now); }
    const r = f.controlDisk.rollout;
    if (!r && now >= RELEASE_AT && opt.withhold) for (const w of [0, 1, 2, 3]) if (!waveAt.has(w) && now >= RELEASE_AT + w * f.o.timing.bake) waveAt.set(w, now);
    if (r && !waveAt.has(r.wave)) waveAt.set(r.wave, now);
    const last = r ? r.waves.length - 1 : 3;
    const active = (x: { wave: number; lasts: number }): boolean => {
      // Policies with fewer waves meet the fault in their last one. Five seconds in, so the wave has landed.
      const at = waveAt.get(Math.min(x.wave, last));
      return at !== undefined && now >= at + 5000 && now < at + 5000 + x.lasts;
    };
    let down = false;
    f.world.attack = false; f.world.dependencyDown = false; f.cutCells.clear();
    for (const x of faults) {
      if (x.kind === 'attack' && now >= x.from && now < x.to) f.world.attack = true;
      if (x.kind === 'dependency' && now >= x.from && now < x.to) f.world.dependencyDown = true;
      if (x.kind === 'dependency-at-wave' && active(x)) f.world.dependencyDown = true;
      if (x.kind === 'control-down' && now >= x.from && now < x.to) down = true;
      if (x.kind === 'control-down-at-wave' && active(x)) down = true;
      if (x.kind === 'cells-cut-at-wave' && active(x)) for (const c of f.cellNames.slice(0, x.cells)) f.cutCells.add(c);
    }
    // A stopped control plane loses its memory and comes back from disk.
    if (down && f.controller) f.controller = null;
    if (!down && !f.controller) f.controller = f.startController(now);
    const changed = f.nodes.filter((n) => n.disk.version === 2).length / f.nodes.length;
    const overloaded = faults.some((x) => x.kind === 'control-overloaded-by-change') && changed > 0.05;
    if (overloaded) controlLost++;
    f.step(now, !overloaded);
    opt.inspect?.(f, now);

    if (now < RELEASE_AT) continue;
    const bad = f.cellNames.filter((c) => f.cellRatio.get(c)! < WELL).length / f.cellNames.length;
    if (bad > 0) { firstBad ??= now; lastBad = now; }
    worst = Math.max(worst, bad);
    const on = f.nodes.filter((n) => n.disk.version === 2).length;
    reached = Math.max(reached, on / f.nodes.length);
    if (delivered === null && f.controlDisk.accepted === 2 && on === f.nodes.length) delivered = (now - RELEASE_AT) / 1000;
    if (opt.timeline) timeline.push({ t: (now - RELEASE_AT) / 1000, ok: [...f.cellRatio.values()].reduce((a, b) => a + b, 0) / f.cellNames.length, changed: on / f.nodes.length });
  }
  const asked = f.totals.asked - base.asked, failed = asked - (f.totals.ok - base.ok);
  const r = f.controlDisk.rollout ?? { status: 'withheld', why: '' };
  return {
    policy: opt.policy.key, scenario: opt.scenario.key, seed: opt.seed,
    failedShare: failed / asked, outageSeconds: failed / asked * (until - RELEASE_AT) / 1000,
    worstCells: worst, reached,
    restoreSeconds: firstBad === null ? 0 : lastBad >= until - 10_000 ? null : (lastBad - firstBad) / 1000 + 1,
    deliveredSeconds: delivered, localUndos: f.localUndos, controlLostSeconds: controlLost, stranded: f.nodes.filter((n) => !n.app.reach('control', until)).length / f.nodes.length, undoReasons: f.undoReasons, final: r.status, why: r.why,
    versionsAtEnd: new Set(f.nodes.map((n) => n.disk.version)).size, ...(opt.timeline ? { timeline } : {}),
  };
}

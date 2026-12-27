// Starts a real fleet, plays its users and its load balancer, causes the faults, and judges what users got.
import { fork, type ChildProcess } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WELL } from '../agent.ts';
import { NODE_CAPACITY } from '../app.ts';
import { BASE, signerOf, type Bundle, type Settings, type Signer } from '../config.ts';
import { signBundle, type CellSeen, type Lane } from '../controller.ts';
import type { NodeInfo } from '../fleet.ts';
import type { Policy } from '../policy.ts';
import { RELEASE_AT, type Scenario } from '../scenarios.ts';
import type { Outcome } from '../sim.ts';
import { scale as scaled, TIMING, type Timing } from '../timing.ts';
import type { ControlOrders, ControlState } from './control.ts';
import type { HostOrders, HostState, HostWorld, NodeState, Undo } from './host.ts';
import { beat, call, METER_BEATS, netErrors, pool, StallMeter } from './net.ts';

export interface RealOptions {
  policy: Policy; scenario: Scenario; seed: number;
  cells?: number; perCell?: number;
  /** Real time per simulated time: 0.1 makes one simulated second last 100 ms. */
  scale?: number;
  /** Length of the run in simulated milliseconds. */
  until?: number;
  hosts?: number; basePort?: number; loss?: number; peersAsked?: number;
  /** Off when other programs keep the disk so busy that flushes take seconds. No fault here is a power cut. */
  fsync?: boolean;
  /** Before scaling. */
  timing?: Timing;
}
export interface RealOutcome extends Omit<Outcome, 'controlLostSeconds' | 'timeline'> {
  /** Why this run does not count. Empty = it does. */
  invalid: string[];
  requests: number;
  /** User requests that got no answer at all, as opposed to a refusal. */
  unanswered: number;
  /** Longest time any process came late to its turn, in real ms. */
  stallMs: number;
}

/** User requests per node and beat. 40 nodes at scale 0.1 make 240 requests per second. */
const RATE = 0.6;
/** Load as a share of the capacity of a full cell, as in the simulator. */
const LOAD = 0.4;
const STALL_BEATS = 2.5;
const ROOT = fileURLToPath(new URL('../../.data/', import.meta.url));

const running = new Set<ChildProcess>();
process.on('exit', () => { for (const p of running) p.kill('SIGKILL'); });

/** Removes data of earlier runners that died before they could clean up. */
function sweep(): void {
  for (const name of existsSync(ROOT) ? readdirSync(ROOT) : []) {
    const pid = Number(/^real-(\d+)-\d+$/.exec(name)?.[1] ?? 0);
    if (!pid) continue;
    try { process.kill(pid, 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') rmSync(join(ROOT, name), { recursive: true, force: true });
    }
  }
}

/** One child process that can be killed and started again. */
class Child {
  private readonly file: string; private readonly name: string; private readonly died: (why: string) => void;
  private proc: ChildProcess | null = null;
  private warm: Promise<ChildProcess> | null = null;
  up = false;
  constructor(file: string, name: string, died: (why: string) => void) { this.file = file; this.name = name; this.died = died; }

  /** Loads the program without giving it anything to do yet, so that `start` takes effect at once. */
  prepare(): Promise<ChildProcess> {
    return this.warm ??= new Promise((resolve, reject) => {
      const p = fork(fileURLToPath(new URL(this.file, import.meta.url)), [], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: ['--max-old-space-size=128', '--max-semi-space-size=4'], // memory is short
      });
      running.add(p);
      p.once('message', () => resolve(p));
      p.once('error', reject);
      p.once('exit', (code, signal) => {
        running.delete(p);
        const mine = this.proc === p || this.warm !== null;
        if (this.proc === p) { this.proc = null; this.up = false; }
        if (mine) this.died(`${this.name} died by itself (${code ?? signal})`);
        reject(new Error(`${this.name} did not start (${code ?? signal})`));
      });
    });
  }
  async start(orders: unknown): Promise<void> {
    const p = await this.prepare();
    this.proc = p; this.warm = null;
    await new Promise<void>((resolve, reject) => {
      p.once('message', () => { this.up = true; resolve(); });
      p.once('exit', () => reject(new Error(`${this.name} stopped while starting`)));
      p.send(orders as object);
    });
  }
  async kill(): Promise<void> {
    const gone = [this.proc, await this.warm?.catch(() => null)].filter((p) => !!p);
    this.proc = null; this.warm = null; this.up = false;
    await Promise.all(gone.map((p) => new Promise<void>((resolve) => {
      if (p.exitCode !== null || p.signalCode !== null) { resolve(); return; }
      p.once('exit', () => resolve());
      p.kill('SIGKILL');
    })));
  }
}

let serial = 0;
export class RealFleet {
  readonly o: Required<RealOptions>;
  readonly timing: Timing;
  readonly infos: NodeInfo[];
  readonly dir = join(ROOT, `real-${process.pid}-${++serial}`);
  readonly author: Signer;
  readonly invalid: string[] = [];
  readonly nodes = new Map<string, NodeState>();
  readonly control: Child;
  readonly hosts: Child[];
  readonly controlPort: number;
  /** Last state read from each process. Survives its death. */
  state: ControlState = { rollout: null, accepted: 1, stall: 0, slowestSave: 0, netErrors: {} };
  hostStates: HostState[] = [];
  world: HostWorld = { attack: false, dependencyDown: false, cutCells: [] };
  readonly undos = new Map<string, Undo>();
  private readonly keys: { controlPrivate: string; controlPublic: string; authorPublic: string };
  private readonly first: Bundle;
  private readonly hostOf = new Map<string, number>();
  private readonly outOfService = new Set<string>();
  private readonly users = pool(48);
  private readonly admin = pool(4);
  private readonly told: string[] = [];
  private readonly turns = new Map<string, number>();
  private readonly cellNames: string[];
  private readonly counts: Map<string, { asked: number; ok: number }>[] = [new Map()];
  private readonly beatMs: number;
  private stall = new StallMeter();
  private epoch = 0;
  private stoppers: (() => void)[] = [];
  private releasedAt: number | null = null;
  private readonly judged = { asked: 0, ok: 0, unanswered: 0, firstBad: null as number | null, lastBad: 0, worst: 0, reached: 0, delivered: null as number | null };

  constructor(opt: RealOptions) {
    this.o = { cells: 5, perCell: 8, scale: 0.1, until: 150_000, hosts: 2, basePort: 4200, loss: 0.005, peersAsked: 2, fsync: true, timing: TIMING, ...opt };
    this.timing = scaled(this.o.timing, this.o.scale);
    this.beatMs = this.timing.heartbeat;
    this.controlPort = this.o.basePort;
    this.cellNames = Array.from({ length: this.o.cells }, (_, i) => `c${i}`);
    // Same names and uplinks as in the simulator, so that both plan the same waves.
    this.infos = this.cellNames.flatMap((cell) => Array.from({ length: this.o.perCell }, (_, i) => ({ node: `${cell}n${i}`, cell, uplink: i % 2 ? 'b' : 'a' })));
    this.infos.forEach((n, i) => {
      // Neighbours in pairs, so that every host holds a part of each cell and of each uplink group.
      this.hostOf.set(n.node, Math.floor(i / 2) % this.o.hosts);
      if (this.o.scenario.uplinkAOut && n.uplink === 'a' && Number(n.cell.slice(1)) % 2 === 0) this.outOfService.add(n.node);
    });
    const pem = () => generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const author = pem(), control = pem();
    this.author = signerOf(createPrivateKey(author.privateKey));
    this.keys = { controlPrivate: control.privateKey, controlPublic: control.publicKey, authorPublic: author.publicKey };
    this.first = signBundle(1, BASE, this.author);
    const died = (why: string) => { this.invalid.push(why); };
    this.control = new Child('./control.ts', 'control plane', died);
    this.hosts = Array.from({ length: this.o.hosts }, (_, i) => new Child('./host.ts', `host ${i}`, died));
  }

  /** For tests that play a dishonest control plane. */
  get controlKey(): Signer { return signerOf(createPrivateKey(this.keys.controlPrivate)); }
  now(): number { return Date.now() - this.epoch; }

  async start(): Promise<void> {
    sweep();
    mkdirSync(this.dir, { recursive: true });
    await Promise.all([this.control, ...this.hosts].map((c) => c.prepare()));
    this.epoch = Date.now();
    await this.startControl();
    await Promise.all(this.hosts.map((_, i) => this.startHost(i)));
    this.stall = new StallMeter();
    await this.look();
    this.stoppers.push(beat(() => this.now(), this.beatMs, 0, () => this.oneBeat()), this.sendRequests());
  }
  startControl(): Promise<void> {
    return this.control.start({
      epoch: this.epoch, port: this.controlPort, journal: join(this.dir, 'control.json'), fsync: this.o.fsync, policy: this.o.policy, timing: this.timing,
      nodes: this.infos, first: this.first, controlPrivate: this.keys.controlPrivate, authorPublic: this.keys.authorPublic,
    } satisfies ControlOrders);
  }
  startHost(i: number): Promise<void> {
    this.told[i] = '';
    return this.hosts[i]!.start({
      epoch: this.epoch, port: this.port(i), dir: this.dir, fsync: this.o.fsync, seed: this.o.seed, scale: this.o.scale, timing: this.timing, rule: this.o.policy.local,
      loss: this.o.loss, peersAsked: this.o.peersAsked, weight: NODE_CAPACITY * LOAD / RATE, nodes: this.infos.filter((n) => this.hostOf.get(n.node) === i),
      first: this.first, controlPort: this.controlPort, authorPublic: this.keys.authorPublic, controlPublic: this.keys.controlPublic,
      portOf: Object.fromEntries([...this.hostOf].map(([n, h]) => [n, this.port(h)])),
    } satisfies HostOrders);
  }
  private port(host: number): number { return this.o.basePort + 1 + host; }
  nodesOf(host: number): string[] { return this.infos.map((n) => n.node).filter((n) => this.hostOf.get(n) === host); }

  async stop(): Promise<void> {
    for (const s of this.stoppers) s();
    await Promise.all([this.control, ...this.hosts].map((c) => c.kill()));
    this.users.destroy(); this.admin.destroy();
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  async release(settings: Settings, lane: Lane = 'normal', version = 2): Promise<void> {
    const r = await call(this.admin, this.controlPort, 'POST', '/submit', { bundle: signBundle(version, settings, this.author), lane }, 2000);
    if (r.status !== 200) throw new Error(`release refused: ${r.body.error}`);
    this.releasedAt = this.now();
  }

  /** Reads the state of every process. A host that does not answer has no nodes in service. */
  private async look(): Promise<void> {
    const ask = (c: Child, port: number, path: string) => (c.up ? call(this.admin, port, 'GET', path, undefined, this.beatMs).then((r) => r.body, () => null) : null);
    const [control, ...hosts] = await Promise.all([ask(this.control, this.controlPort, '/status'), ...this.hosts.map((h, i) => ask(h, this.port(i), '/state'))]);
    // The worst value counts, also from a control plane process that has since been replaced.
    if (control) this.state = { ...control, stall: Math.max(control.stall, this.state.stall), slowestSave: Math.max(control.slowestSave, this.state.slowestSave) };
    hosts.forEach((h: HostState | null, i) => {
      if (!h) { for (const n of this.nodesOf(i)) { const s = this.nodes.get(n); if (s) s.up = false; } return; }
      this.hostStates[i] = h;
      for (const n of h.nodes) this.nodes.set(n.node, n);
      for (const u of h.undos) this.undos.set(`${u.node}/${u.attempt}/${u.at}`, u);
    });
  }

  /** What a load balancer does once per beat, followed by the judge's own look. */
  private async oneBeat(): Promise<void> {
    await Promise.all(this.hosts.map(async (h, i) => {
      const want = JSON.stringify(this.world);
      if (h.up && this.told[i] !== want) await call(this.admin, this.port(i), 'POST', '/world', this.world, this.beatMs).then(() => { this.told[i] = want; }, () => {});
    }));
    await this.look();
    const seen = this.cellsSeen();
    this.counts.unshift(new Map());
    this.counts.length = Math.min(this.counts.length, METER_BEATS);
    if (this.control.up) await call(this.admin, this.controlPort, 'POST', '/cells', Object.fromEntries(seen), this.beatMs).catch(() => {});
    if (this.releasedAt !== null) this.judge(seen);
  }
  private cellsSeen(): Map<string, CellSeen> {
    return new Map(this.cellNames.map((c) => {
      const asked = this.counts.reduce((n, m) => n + (m.get(c)?.asked ?? 0), 0), ok = this.counts.reduce((n, m) => n + (m.get(c)?.ok ?? 0), 0);
      return [c, { ratio: asked ? ok / asked : 1, received: asked * NODE_CAPACITY * LOAD / RATE / this.counts.length }];
    }));
  }
  private judge(seen: Map<string, CellSeen>): void {
    const j = this.judged, t = this.now();
    const bad = [...seen.values()].filter((c) => c.ratio < WELL).length / seen.size;
    if (bad > 0) { j.firstBad ??= t; j.lastBad = t; }
    j.worst = Math.max(j.worst, bad);
    const on = [...this.nodes.values()].filter((n) => n.version === 2).length / this.infos.length;
    j.reached = Math.max(j.reached, on);
    if (j.delivered === null && this.state.accepted === 2 && on === 1) j.delivered = t - this.releasedAt!;
  }

  /** Users send at a fixed pace, whether or not earlier requests were answered. */
  private sendRequests(): () => void {
    const start = this.now(), perMs = RATE * this.o.perCell / this.beatMs;
    const sent = this.cellNames.map((_, i) => i / this.cellNames.length);
    const timer = setInterval(() => {
      this.cellNames.forEach((cell, i) => {
        for (const due = (this.now() - start) * perMs; sent[i]! < due; sent[i]!++) void this.request(cell);
      });
    }, 5);
    return () => clearInterval(timer);
  }
  /** Splits a cell's users over the nodes in service, evenly and in proportion to what each can do. */
  private pick(cell: string): string | null {
    let total = 0, best: string | null = null;
    for (const { node, cell: c } of this.infos) {
      if (c !== cell) continue;
      const s = this.nodes.get(node);
      if (!s || !s.up || s.drained || this.outOfService.has(node)) { this.turns.delete(node); continue; }
      total += s.capacity;
      this.turns.set(node, (this.turns.get(node) ?? 0) + s.capacity);
      if (best === null || this.turns.get(node)! > this.turns.get(best)!) best = node;
    }
    if (best !== null) this.turns.set(best, this.turns.get(best)! - total);
    return best;
  }
  private async request(cell: string): Promise<void> {
    const counts = this.releasedAt !== null, node = this.pick(cell);
    let ok = false, unanswered = false;
    if (node !== null) {
      try { ok = (await call(this.users, this.port(this.hostOf.get(node)!), 'GET', `/n/${node}/work`, undefined, Math.max(500, this.beatMs))).status === 200; } catch { unanswered = true; }
    }
    const m = this.counts[0]!, c = m.get(cell) ?? { asked: 0, ok: 0 };
    m.set(cell, { asked: c.asked + 1, ok: c.ok + Number(ok) });
    if (counts) { this.judged.asked++; this.judged.ok += Number(ok); this.judged.unanswered += Number(unanswered); }
  }

  outcome(): RealOutcome {
    const { judged: j, o } = this, k = o.scale * 1000, end = this.now(), r = this.state.rollout;
    const undoReasons: Record<string, number> = {};
    for (const u of this.undos.values()) undoReasons[u.why] = (undoReasons[u.why] ?? 0) + 1;
    const stalls: [string, number, number][] = [
      ['runner', this.stall.worst, 0], ['control plane', this.state.stall, this.state.slowestSave],
      ...this.hostStates.map((h, i): [string, number, number] => [`host ${i}`, h.stall, h.slowestSave]),
    ];
    const stallMs = Math.max(...stalls.map(([, ms]) => ms));
    const invalid = [...this.invalid];
    for (const [who, ms, save] of stalls) if (ms > STALL_BEATS * this.beatMs) invalid.push(`${who} stalled for ${Math.round(ms)} ms (slowest save ${Math.round(save)} ms)`);
    if ([netErrors, this.state.netErrors, ...this.hostStates.map((h) => h.netErrors)].some((e) => e.ENOBUFS)) invalid.push('ENOBUFS');
    const failedShare = j.asked ? 1 - j.ok / j.asked : 0, all = [...this.nodes.values()];
    return {
      policy: o.policy.key, scenario: o.scenario.key, seed: o.seed,
      failedShare, outageSeconds: failedShare * (end - (this.releasedAt ?? end)) / k, worstCells: j.worst, reached: j.reached,
      restoreSeconds: j.firstBad === null ? 0 : j.lastBad >= end - 10 * k ? null : (j.lastBad - j.firstBad) / k + 1,
      deliveredSeconds: j.delivered === null ? null : j.delivered / k,
      localUndos: this.undos.size, undoReasons, stranded: all.filter((n) => !n.reachesControl).length / all.length,
      final: r?.status ?? 'none', why: r?.why ?? '', versionsAtEnd: new Set(all.map((n) => n.version)).size,
      invalid, requests: j.asked, unanswered: j.unanswered, stallMs: Math.round(stallMs),
    };
  }
}

/** Plays one scenario from start to end. */
export async function runReal(opt: RealOptions): Promise<RealOutcome> {
  const f = new RealFleet(opt);
  const k = f.o.scale, { scenario, until } = f.o;
  // Counted per process, and one process may do several runs.
  delete netErrors.ENOBUFS;
  try {
    await f.start();
    const waveAt = new Map<number, number>();
    let released = false;
    for (;;) {
      const t = f.now() / k; // simulated ms
      if (t >= until || f.invalid.length > 0) break;
      if (!released && t >= RELEASE_AT) {
        released = true;
        const s = scenario.change(BASE, RELEASE_AT);
        // The only setting that is a moment in time.
        await f.release({ ...s, certNotAfter: s.certNotAfter === null ? null : s.certNotAfter * k }, scenario.lane);
      }
      const r = f.state.rollout;
      if (r && !waveAt.has(r.wave)) waveAt.set(r.wave, t);
      const active = (x: { wave: number; lasts: number }): boolean => {
        const at = r ? waveAt.get(Math.min(x.wave, r.waves.length - 1)) : undefined;
        return at !== undefined && t >= at + 5000 && t < at + 5000 + x.lasts;
      };
      const world: HostWorld = { attack: false, dependencyDown: false, cutCells: [] };
      let down = false;
      for (const x of scenario.faults ?? []) {
        if (x.kind === 'attack' && t >= x.from && t < x.to) world.attack = true;
        if (x.kind === 'dependency' && t >= x.from && t < x.to) world.dependencyDown = true;
        if (x.kind === 'dependency-at-wave' && active(x)) world.dependencyDown = true;
        if (x.kind === 'control-down' && t >= x.from && t < x.to) down = true;
        if (x.kind === 'control-down-at-wave' && active(x)) down = true;
        if (x.kind === 'cells-cut-at-wave' && active(x)) world.cutCells = f.infos.map((n) => n.cell).filter((c) => Number(c.slice(1)) < x.cells);
        if (x.kind === 'control-overloaded-by-change') throw new Error('this fault exists only in the simulator');
      }
      f.world = world;
      // The replacement process loads its code early and then waits, so the outage lasts as long as planned.
      if (down && f.control.up) { await f.control.kill(); void f.control.prepare().catch(() => {}); }
      if (!down && !f.control.up) await f.startControl();
      await new Promise((done) => setTimeout(done, 1000 * k / 4));
    }
    return f.outcome();
  } finally { await f.stop(); }
}

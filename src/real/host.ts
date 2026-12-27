// Many light nodes in one real process, so that a fleet fits on a laptop. Each node has its own program, agent and
// journal, and reaches the others only over HTTP, even when they share the process. What the nodes of one host do share
// is a process crash, a stalled event loop and the connection pool.
import { createPublicKey } from 'node:crypto';
import { join } from 'node:path';
import { Agent, firstDisk, type Disk, type Sample } from '../agent.ts';
import { App, type World } from '../app.ts';
import { verifierOf, type Bundle } from '../config.ts';
import type { LocalRule, PeerView } from '../evidence.ts';
import type { NodeInfo } from '../fleet.ts';
import { Journal, slowest } from '../journal.ts';
import { rng } from '../rng.ts';
import type { Timing } from '../timing.ts';
import { beat, call, child, METER_BEATS, netErrors, pool, serve, StallMeter, type Reply } from './net.ts';

export interface HostOrders {
  epoch: number; port: number; dir: string; fsync: boolean; seed: number; scale: number; timing: Timing; rule: LocalRule; loss: number; peersAsked: number;
  /** One real request stands for this many, so that a laptop can carry the load of a busy fleet. */
  weight: number;
  nodes: NodeInfo[]; first: Bundle; controlPort: number; authorPublic: string; controlPublic: string;
  /** Port of the host of every node in the fleet. */
  portOf: Record<string, number>;
}
export interface HostWorld extends World { cutCells: string[] }
export interface Undo { node: string; version: number; attempt: number; why: string; at: number }
export interface NodeState { node: string; version: number; phase: Disk['phase']; up: boolean; capacity: number; drained: boolean; reachesControl: boolean }
export interface HostState { nodes: NodeState[]; undos: Undo[]; rejected: number; stall: number; slowestSave: number; netErrors: Record<string, number> }

child<HostOrders>(async (o) => {
  const now = (): number => Date.now() - o.epoch;
  const every = o.timing.heartbeat;
  const random = rng(o.seed * 1000 + o.port);
  const keys = { author: verifierOf(createPublicKey(o.authorPublic)), control: verifierOf(createPublicKey(o.controlPublic)) };
  const pools = { control: pool(8), peers: pool(8) };
  const everyone = Object.keys(o.portOf);
  const undos: Undo[] = [];
  let rejected = 0;
  let world: HostWorld = { attack: false, dependencyDown: false, cutCells: [] };
  /** Ports where nobody listened. One caller at a time tests them again (true), or the retries would use up all sockets. */
  const closed = new Map<number, boolean>();

  // A durable save blocks this process for 10 to 20 ms. When a wave lands, a dozen nodes save at once, and on separate
  // machines they would not hold each other up. So nodes that may save go one by one and requests are answered in between.
  let queue: Promise<void> = Promise.resolve();
  const inTurn = (f: () => void): Promise<void> => {
    const mine = queue.then(() => new Promise<void>((done) => setImmediate(done))).then(f);
    queue = mine.catch(() => {});
    return mine;
  };

  class Node {
    readonly info: NodeInfo;
    private readonly app = new App(90 * o.scale * (0.8 + random() * 0.4));
    private readonly agent: Agent;
    private restartAt = 0;
    private startedAt = 0;
    private requests: { at: number; ok: boolean }[] = [];
    private credit = random();

    constructor(info: NodeInfo) {
      this.info = info;
      const journal = new Journal<Disk>(join(o.dir, `${info.node}.json`), o.fsync);
      let disk = journal.load() ?? firstDisk(o.first);
      this.agent = new Agent({ node: info.node, cell: info.cell, rule: o.rule, timing: o.timing, keys }, {
        save: (d) => {
          journal.save(d);
          if (d.undid && d.undid !== disk.undid) undos.push({ node: info.node, ...d.undid });
          disk = d;
        },
        // Requests answered under the old settings say nothing about the new ones.
        apply: (s) => { this.startedAt = now(); this.app.load(s, this.startedAt); this.requests = []; },
      }, disk, now());
    }

    /** One user request. Good and bad answers take turns in the right proportion instead of being drawn by chance. */
    work(): Reply {
      const t = now();
      if (!this.app.up) return { status: 503, body: null };
      const r = { at: t, ok: false };
      this.requests.push(r);
      this.credit += this.app.quality(t, world) * Math.min(1, this.app.capacity() / this.rate(t));
      if (this.credit >= 1) { this.credit -= 1; r.ok = true; }
      return { status: r.ok ? 200 : 503, body: null };
    }
    /** Load over the last few beats, in requests per simulated second, the unit of App.capacity(). */
    private rate(t: number): number {
      while (this.requests.length > 0 && this.requests[0]!.at <= t - METER_BEATS * every) this.requests.shift();
      const beats = Math.min(METER_BEATS, Math.max(METER_BEATS - 1, (t - this.startedAt) / every));
      return this.requests.length * o.weight / beats;
    }
    private sample(t: number): Sample {
      const received = this.rate(t), n = this.requests.length;
      const served = n === 0 ? 0 : received * this.requests.filter((r) => r.ok).length / n;
      return { received, served, util: Math.min(2, received / this.app.capacity()), up: this.app.up };
    }

    /** The node's firewall. Everything the agent sends goes through here, and the settings now running decide. */
    private async send(dest: 'control' | 'peers', port: number, method: string, path: string, body?: unknown): Promise<any> {
      if (!this.app.reach(dest, now())) throw new Error('stopped by own firewall or certificate');
      if (dest === 'control' && world.cutCells.includes(this.info.cell)) throw new Error('network is cut');
      if (random() < o.loss) throw new Error('request lost');
      const wasClosed = closed.has(port);
      if (closed.get(port)) throw new Error('port is closed, another node is testing it');
      if (wasClosed) closed.set(port, true);
      let r: Reply;
      try { r = await call(pools[dest], port, method, path, body, every * 0.8); } catch (e) {
        if (wasClosed || ['ECONNREFUSED', 'NO_CONNECT'].includes((e as NodeJS.ErrnoException).code ?? '')) closed.set(port, false);
        throw e;
      }
      closed.delete(port);
      if (r.status !== 200 || random() < o.loss) throw new Error('no usable answer');
      return r.body;
    }
    private async askPeers(): Promise<PeerView[]> {
      // The agent makes no use of answers unless it has something to decide, so do not ask for nothing.
      const { phase } = this.agent.disk, sick = this.agent.health === 'sick';
      if (o.rule !== 'compare' || phase === 'settled' || !(sick || (phase === 'trial' && !this.agent.hears(now())))) return [];
      const asked = Array.from({ length: o.peersAsked }, () => everyone[Math.floor(random() * everyone.length)]!);
      const got = await Promise.allSettled(asked.map((n) => this.send('peers', o.portOf[n]!, 'GET', `/n/${n}/peer`)));
      return got.flatMap((g) => (g.status === 'fulfilled' ? [g.value as PeerView] : []));
    }
    /** One beat: restart a crashed program, report, ask others, decide. Same order as in the simulator. */
    async live(): Promise<void> {
      const t = now();
      if (!this.app.up && t >= this.restartAt) { this.restartAt = t + 2000 * o.scale; this.app.load(this.app.settings!, t); }
      const [peers, answer] = await Promise.all([
        this.askPeers(), this.send('control', o.controlPort, 'POST', '/report', this.agent.report(t)).catch(() => null),
      ]);
      await inTurn(() => { if (answer && !this.agent.receive(answer.directive, answer.bundle, now())) rejected++; });
      await inTurn(() => this.agent.tick(this.sample(now()), peers, now()));
    }

    state(): NodeState {
      const { version, phase } = this.agent.disk, { app } = this;
      return {
        node: this.info.node, version, phase, up: app.up, capacity: app.capacity(),
        drained: app.settings!.drain.includes(this.info.uplink), reachesControl: app.reach('control', now()),
      };
    }
    /** A closed firewall also keeps answers from leaving. */
    peer(): Reply {
      return this.app.reach('peers', now()) ? { status: 200, body: this.agent.view(now()) } : { status: 403, body: null };
    }
  }

  const nodes = new Map(o.nodes.map((i) => [i.node, new Node(i)]));
  const stall = new StallMeter();
  await serve(o.port, (method, path, body) => {
    if (path === '/state') {
      const state: HostState = { nodes: [...nodes.values()].map((n) => n.state()), undos, rejected, stall: stall.worst, slowestSave: slowest.save, netErrors };
      return { status: 200, body: state };
    }
    if (method === 'POST' && path === '/world') {
      if (typeof body?.attack !== 'boolean' || typeof body.dependencyDown !== 'boolean' || !Array.isArray(body.cutCells)) return { status: 400, body: { error: 'malformed' } };
      world = body; return { status: 200, body: {} }; }
    const [, , name, what] = path.split('/');
    const n = nodes.get(name ?? '');
    if (n && what === 'work') return n.work();
    if (n && what === 'peer') return n.peer();
    return { status: 404, body: null };
  });
  // Nodes take their beats at different moments, as separate machines would.
  let i = 0;
  for (const n of nodes.values()) beat(now, every, every * (i++ + 0.5) / nodes.size, () => n.live());
});

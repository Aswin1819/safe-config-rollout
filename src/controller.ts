// The control plane: decides which node should run what, and watches what happens.
import { bundleBody, directiveBody, spread, validate, type Bundle, type Directive, type Settings, type Signer } from './config.ts';
import type { Report } from './agent.ts';
import { unsafeCells, type NodeInfo, type Possible } from './fleet.ts';
import type { Policy } from './policy.ts';
import type { Timing } from './timing.ts';

export type Lane = 'normal' | 'emergency';
export interface Rollout {
  version: number; base: number; attempt: number; lane: Lane;
  waves: string[][]; wave: number; waveSince: number;
  status: 'queued' | 'running' | 'alarm' | 'undone' | 'done' | 'refused';
  why: string; startedAt: number; endedAt: number | null; retries: number;
  /** Nodes unreachable since before it started. Their silence says nothing about the change, until they first report. */
  absent: string[];
  /** Load and use of each cell before it started. */
  usual: Record<string, { util: number; load: number }>;
}
export interface ControlDisk { seqCeiling: number; attempt: number; accepted: number; bundles: Bundle[]; rollout: Rollout | null; aliveAt: number }
export interface ControlEnv { save(d: ControlDisk): void }
export interface CellSeen { ratio: number; received: number }

const SEQ_BLOCK = 100_000;
const MAX_RETRIES = 3;
/** Extra share of trouble among changed nodes, compared with unchanged ones, that stops a rollout. */
export const GATE = 0.05;
export const HEADROOM = 0.9;
const UNPROVEN = 'too few good reports';

export const firstControlDisk = (b: Bundle): ControlDisk => ({ seqCeiling: 1, attempt: 1, accepted: b.version, bundles: [b], rollout: null, aliveAt: 0 });

export class Controller {
  disk: ControlDisk;
  private readonly policy: Policy; private readonly timing: Timing; private readonly nodes: NodeInfo[];
  private readonly signer: Signer; private readonly env: ControlEnv;
  private seq: number;
  private readonly sent = new Map<string, Directive>();
  private readonly reports = new Map<string, { r: Report; at: number }>();
  private readonly badSince = new Map<string, number>();
  private cells = new Map<string, CellSeen>();
  private readonly cellBad = new Map<string, number>();
  /** When each node first reported running the current rollout's version. */
  private readonly arrived = new Map<string, number>();
  private readonly bootAt: number;
  private readonly interrupted: boolean;
  private place = new Map<string, number>();
  private readonly cellOf: Map<string, string>;
  private readonly uplinkOf: Map<string, string>;
  /** Since when the fleet has been well again during an alarm. */
  private wellSince: number | null = null;

  constructor(o: { policy: Policy; timing: Timing; nodes: NodeInfo[]; signer: Signer }, env: ControlEnv, disk: ControlDisk, now: number) {
    this.policy = o.policy; this.timing = o.timing; this.nodes = o.nodes; this.signer = o.signer; this.env = env;
    this.disk = disk; this.bootAt = now;
    this.cellOf = new Map(o.nodes.map((n) => [n.node, n.cell]));
    this.uplinkOf = new Map(o.nodes.map((n) => [n.node, n.uplink]));
    // Numbers below the old ceiling may have been sent before a crash, so continue above it.
    this.seq = disk.seqCeiling;
    this.interrupted = disk.rollout?.status === 'running';
    this.index();
    const r = disk.rollout;
    this.save({ seqCeiling: this.seq + SEQ_BLOCK, aliveAt: now, ...(r?.status === 'running' ? { rollout: { ...r, waveSince: now } } : {}) });
  }

  /** Stored first. If storing fails, this process still believes what the disk says. */
  private save(change: Partial<ControlDisk>): void {
    const next = { ...this.disk, ...change };
    this.env.save(next);
    this.disk = next;
  }
  private update(change: Partial<Rollout>): void {
    if (this.disk.rollout) this.save({ rollout: { ...this.disk.rollout, ...change } });
  }
  private index(): void {
    this.place = new Map((this.disk.rollout?.waves ?? []).flatMap((w, i) => w.map((n) => [n, i] as const)));
  }
  private settings(version: number): Settings { return this.disk.bundles.find((b) => b.version === version)!.settings; }

  /** Accepts a signed configuration and plans who gets it when. */
  submit(b: Bundle, lane: Lane, now: number): Rollout {
    const bad = validate(b.settings);
    if (bad.length > 0) throw new Error(`malformed: ${bad.join(', ')}`);
    const old = this.disk.rollout;
    const busy = old !== null && ['running', 'alarm', 'queued'].includes(old.status);
    if (busy && lane !== 'emergency') throw new Error(`version ${old.version} is still in progress`);
    if (b.version <= Math.max(...this.disk.bundles.map((x) => x.version))) throw new Error('version must increase');
    const rollout: Rollout = {
      version: b.version, base: this.disk.accepted, attempt: this.disk.attempt + 1, lane, waves: this.plan(b.version, lane, (n) => this.silent(n, now)), wave: 0,
      waveSince: now, status: 'queued', why: '', startedAt: now, endedAt: null, retries: 0,
      absent: this.nodes.filter((n) => this.silent(n.node, now)).map((n) => n.node), usual: {},
    };
    this.save({ bundles: [...this.disk.bundles.filter((x) => x.version === this.disk.accepted), b], attempt: rollout.attempt, rollout });
    this.index(); this.badSince.clear(); this.cellBad.clear(); this.arrived.clear();
    this.admit(now);
    return this.disk.rollout!;
  }

  private plan(version: number, lane: Lane, away: (node: string) => boolean): string[][] {
    const { order } = this.policy;
    const all = this.nodes.map((n) => n.node);
    if (order === 'all') return [all];
    // Nodes that cannot be reached or have no traffic make useless canaries, so they go last.
    const useless = (n: string) => away(n) ? 2 : this.reports.get(n)?.r.health === 'idle' ? 1 : 0;
    const mixed = [...all].sort((a, b) => useless(a) - useless(b) || spread(`${version}/${a}`) - spread(`${version}/${b}`));
    const gone = (c: string) => this.nodes.every((n) => n.cell !== c || away(n.node));
    const cells = [...new Set(this.nodes.map((n) => n.cell))].sort((a, b) => Number(gone(a)) - Number(gone(b)) || spread(`${version}/${a}`) - spread(`${version}/${b}`));
    const inCells = (l: string[]) => mixed.filter((m) => l.includes(this.cellOf.get(m)!));
    const first = Math.max(1, Math.round(all.length * 0.01));
    if (order === 'percent') {
      const cuts = lane === 'emergency' ? [0.1, 1] : [0.01, 0.1, 0.3, 1];
      const at = cuts.map((c) => Math.max(first, Math.round(all.length * c)));
      return at.map((to, i) => mixed.slice(at[i - 1] ?? 0, to)).filter((w) => w.length > 0);
    }
    const third = Math.max(2, Math.round(cells.length * 0.3));
    const one = inCells(cells.slice(0, 1));
    if (lane === 'emergency') return [one, inCells(cells.slice(1))];
    return [one.slice(0, first), one.slice(first), inCells(cells.slice(1, third)), inCells(cells.slice(third))].filter((w) => w.length > 0);
  }

  /** Every mix the nodes could reach, by finishing, undoing or lagging, must still carry the load. */
  private admit(now: number): void {
    const r = this.disk.rollout!, usual = this.cellLoads();
    if (this.policy.mixture) {
      // No measured load is not the same as no load. After a restart, wait for the first numbers.
      if (new Set(this.cellOf.values()).size > usual.size) { this.update({ status: 'queued', why: 'load not measured yet' }); return; }
      const demand = new Map([...usual].map(([c, u]) => [c, u.load]));
      const at = (versions: (n: string) => number[], silentIsDead: boolean): Possible[] => this.nodes.map((info) => {
        const seen = this.reports.get(info.node)?.r, stored = versions(info.node).map((v) => this.disk.bundles.find((b) => b.version === v)?.settings);
        const out = stored.includes(undefined) || seen?.up === false || (seen?.received === 0 && this.running(seen, info)) || (silentIsDead && this.silent(info.node, now));
        return { info, outOfService: out, settings: stored.filter((x) => x !== undefined) };
      });
      const unsafe = (versions: (n: string) => number[], silentIsDead: boolean) => unsafeCells(at(versions, silentIsDead), at(() => [r.base], silentIsDead), demand);
      const end = unsafe(() => [r.version], false);
      if (end.length > 0) { this.update({ status: 'refused', why: `cells ${end.join(' ')} could not carry their load`, endedAt: now }); return; }
      const mixed = (n: string): number[] => {
        const seen = this.reports.get(n)?.r;
        // A node we have not heard from, or on a version no longer stored here, could be running anything: count on nothing from it.
        const own = seen ? [seen.version, ...(seen.phase === 'settled' ? [] : [seen.previous])] : [-1];
        // It may have acted on what it was sent since that report.
        const sent = this.sent.get(n);
        if (seen && sent && sent.seq > seen.seq) own.push(sent.version);
        return [...new Set([r.version, r.base, ...own])];
      };
      // A silent node may be dead, or alive and only out of our reach. It must be safe either way.
      const mix = [...new Set([...unsafe(mixed, false), ...unsafe(mixed, true)])];
      if (mix.length > 0) { this.update({ status: 'queued', why: `an undo by nodes in ${mix.join(' ')} would leave too little capacity` }); return; }
    }
    this.update({ status: 'running', why: '', waveSince: now, usual: Object.fromEntries(usual) });
  }
  /** A node with no traffic although its configuration keeps it in service was taken out by something else. */
  private running(seen: Report, info: NodeInfo): boolean {
    const b = this.disk.bundles.find((x) => x.version === seen.version);
    return !b || !b.settings.drain.includes(info.uplink);
  }

  private wanted(node: string): { version: number; attempt: number; mode: Directive['mode'] } {
    const r = this.disk.rollout;
    const place = this.place.get(node);
    if (r && place !== undefined && (r.status === 'running' || r.status === 'alarm') && place <= r.wave) {
      const passed = place < r.wave && this.policy.confirm === 'wave';
      return { version: r.version, attempt: r.attempt, mode: passed ? 'keep' : 'trial' };
    }
    return { version: this.disk.accepted, attempt: r?.attempt ?? 1, mode: r?.status === 'queued' ? 'seal' : 'keep' };
  }

  /** One node reports in and learns what it should run. */
  handle(report: Report, now: number): { directive: Directive; bundle: Bundle | null } {
    this.reports.set(report.node, { r: report, at: now });
    if (report.version !== this.disk.rollout?.version) this.arrived.delete(report.node);
    else if (!this.arrived.has(report.node)) this.arrived.set(report.node, now);
    const want = this.wanted(report.node);
    let d = this.sent.get(report.node);
    // A node that undid an accepted version by itself is asked again only if the version is fine elsewhere.
    const drifted = d !== undefined && report.seq === d.seq && report.version !== d.version && d.mode !== 'trial'
      && (report.undid?.version !== d.version || (report.undid.ago >= this.timing.settle * 4 && this.fineElsewhere(d.version, now)));
    if (!d || drifted || d.version !== want.version || d.attempt !== want.attempt || d.mode !== want.mode) {
      if (++this.seq >= this.disk.seqCeiling) this.save({ seqCeiling: this.seq + SEQ_BLOCK });
      const body = { seq: this.seq, node: report.node, ...want };
      d = { ...body, sig: this.signer.sign(directiveBody(body)) };
      this.sent.set(report.node, d);
    }
    return { directive: d, bundle: report.version === d.version ? null : this.disk.bundles.find((b) => b.version === d.version) ?? null };
  }

  private fineElsewhere(version: number, now: number): boolean {
    const on = this.nodes.filter((n) => this.reports.get(n.node)?.r.version === version);
    return on.length > 0 && on.filter((n) => this.bad(n.node, now)).length * 2 < on.length;
  }
  /** Enough nodes undid the accepted version and got better, while those still on it did not. */
  private undoneByNodes(version: number, now: number): boolean {
    const better = this.nodes.filter((n) => {
      const r = this.reports.get(n.node)?.r;
      return r?.undid?.version === version && r.undid.ago >= this.timing.settle && !this.bad(n.node, now);
    });
    return better.length > this.nodes.length * GATE && !this.fineElsewhere(version, now);
  }
  private silent(node: string, now: number): boolean {
    return now - (this.reports.get(node)?.at ?? this.bootAt) >= this.timing.silence;
  }
  private cellLoads(): Map<string, { util: number; load: number }> {
    const out = new Map<string, { util: number; load: number }>();
    for (const [cell, c] of this.cells) {
      const util = this.nodes.filter((n) => n.cell === cell).map((n) => this.reports.get(n.node)?.r).filter((x): x is Report => !!x && x.received > 0).map((x) => x.util);
      out.set(cell, { util: util.length ? util.reduce((a, b) => a + b, 0) / util.length : 0, load: c.received });
    }
    return out;
  }

  /** What users of each cell saw in the last second, as counted by the load balancer. */
  observeCells(seen: Map<string, CellSeen>): void { this.cells = seen; }

  tick(now: number): void {
    if (now - this.disk.aliveAt >= this.timing.silence) this.save({ aliveAt: now });
    for (const n of this.nodes) {
      const r = this.reports.get(n.node)?.r;
      const bad = this.silent(n.node, now) || r?.health === 'sick' || (r?.replaced.length ?? 0) > 0;
      if (!bad) this.badSince.delete(n.node);
      else if (!this.badSince.has(n.node)) this.badSince.set(n.node, now);
    }
    for (const [c, s] of this.cells) {
      if (s.ratio >= 0.95) this.cellBad.delete(c);
      else if (!this.cellBad.has(c)) this.cellBad.set(c, now);
    }
    const r = this.disk.rollout;
    if (!r) return;
    if (r.status === 'queued') {
      this.admit(now);
      return;
    }
    if (now - this.bootAt < this.timing.silence + this.timing.sickFor) return; // just started: nobody has reported yet

    if (r.status === 'done') {
      // After the end there is nobody left to compare with. Automatic rollback watches a little longer, people always do.
      if (now - r.endedAt! > this.timing.probation) return;
      if (this.undoneByNodes(r.version, now)) { this.stop('undone', 'nodes undid it and got better', now); return; }
      if (!this.widespread(now)) return;
      if (this.policy.rollback === 'auto' && now - r.endedAt! < this.bake(r)) this.stop('undone', 'trouble after the end', now);
      else this.stop('alarm', 'trouble after the end', now);
      return;
    }
    if (r.status === 'alarm') { this.alarm(r, now); return; }
    if (r.status !== 'running') return;

    if (this.interrupted && r.retries < MAX_RETRIES) {
      // Nodes that ended their trial while this process was away did not judge the change. Ask them again.
      const waiting = this.changed(r).some((n) => {
        const u = this.reports.get(n)?.r.undid;
        return u?.attempt === r.attempt && !u.why.startsWith('sick') && now - u.ago - this.timing.silence <= this.bootAt;
      });
      if (waiting) {
        const attempt = this.disk.attempt + 1;
        this.save({ attempt });
        this.update({ attempt, retries: r.retries + 1, waveSince: now });
        return;
      }
    }
    if (r.absent.some((n) => (this.reports.get(n)?.at ?? 0) > r.startedAt)) {
      this.update({ absent: r.absent.filter((n) => (this.reports.get(n)?.at ?? 0) <= r.startedAt) });
      return;
    }
    const why = this.trouble(r, now);
    if (why) { this.stop(this.policy.rollback === 'auto' ? 'undone' : 'alarm', why, now); return; }
    // Trouble that the comparison does not pin on the change. Wait for it to pass, unless changed nodes do clearly better.
    if (now - r.waveSince >= this.shownAfter() && this.widespread(now) && !this.betterWith(r, now)) { this.stop('alarm', 'widespread trouble', now); return; }
    if (now - r.waveSince < this.bake(r)) return;
    if (!this.proven(r, now)) {
      // Neither good enough to go on nor bad enough to stop. Do not wait for ever without telling anybody.
      if (now - r.waveSince >= this.bake(r) + this.timing.human) this.stop('alarm', UNPROVEN, now);
      return;
    }
    if (r.wave + 1 < r.waves.length) this.update({ wave: r.wave + 1, waveSince: now });
    else this.save({ accepted: r.version, rollout: { ...r, status: 'done', endedAt: now } });
  }

  /** The rollout is paused and a person has been called. If the trouble passes before they act, it goes on. */
  private alarm(r: Rollout, now: number): void {
    const over = this.disk.accepted === r.version; // called after the end
    if (over && this.undoneByNodes(r.version, now)) { this.stop('undone', 'nodes undid it and got better', now); return; }
    const why = over ? null : this.trouble(r, now);
    if (why && this.policy.rollback === 'auto') { this.stop('undone', why, now); return; }
    if (why || (this.widespread(now) && !this.betterWith(r, now)) || (r.why === UNPROVEN && !this.proven(r, now))) this.wellSince = null;
    else if (now - (this.wellSince ??= now) >= this.timing.silence) {
      this.wellSince = null;
      this.update(over ? { status: 'done', why: '' } : { status: 'running', why: '', endedAt: null, waveSince: now });
      return;
    }
    if (now - r.endedAt! >= this.timing.human) this.stop('undone', `${why ?? r.why}; undone by a person`, now);
  }
  /**
   * No bad news is not good news: nearly all changed nodes must report, on the new version and well, right now.
   * And somebody in the newest wave must be serving users, or be out of service because the change says so.
   */
  private proven(r: Rollout, now: number): boolean {
    const good = (n: string) => !this.silent(n, now) && this.reports.get(n)!.r.version === r.version && this.reports.get(n)!.r.health !== 'sick';
    const enough = (l: string[]) => l.filter((n) => !good(n)).length <= Math.max(l.length > 2 ? 1 : 0, l.length * GATE);
    const drain = this.settings(r.version).drain;
    const shows = (n: string) => good(n) && (this.reports.get(n)!.r.health === 'ok' || drain.includes(this.uplinkOf.get(n)!));
    const here = (l: string[]) => l.filter((n) => !r.absent.includes(n));
    const newest = here(r.waves[r.wave]!);
    return this.changed(r).some(shows) && enough(here(this.changed(r))) && enough(newest) && (newest.length === 0 || newest.some(shows));
  }

  /** A node may have been unwell before it changed. Each wave gets this long to show what the change does. */
  private shownAfter(): number { return this.timing.heartbeat * 2 + this.timing.sickFor; }
  private bake(r: Rollout): number { return this.timing.bake * this.policy.bake * (r.lane === 'emergency' ? 1 / 3 : 1); }
  private stop(status: 'undone' | 'alarm', why: string, now: number): void {
    const r = this.disk.rollout!;
    // An alarm changes nothing yet; only undoing goes back to the old version.
    this.save({ ...(status === 'undone' ? { accepted: r.base } : {}), rollout: { ...r, status, why, endedAt: now } });
  }
  private changed(r: Rollout): string[] { return r.waves.slice(0, r.wave + 1).flat(); }
  private bad(node: string, now: number): boolean { return now - (this.badSince.get(node) ?? now) >= this.timing.sickFor; }
  private widespread(now: number): boolean {
    const cells = [...this.cellBad.values()].filter((at) => now - at >= this.timing.sickFor).length;
    // Nodes that were away before the change are a known problem, not news.
    const away = new Set(this.disk.rollout?.absent ?? []), here = this.nodes.filter((n) => !away.has(n.node));
    return cells > 0 || here.filter((n) => this.bad(n.node, now)).length > here.length * GATE;
  }
  private betterWith(r: Rollout, now: number): boolean {
    const share = (l: string[]) => l.filter((n) => this.bad(n, now)).length / l.length;
    const changed = this.changed(r), rest = r.waves.slice(r.wave + 1).flat();
    return rest.length > 0 && share(changed) < share(rest) - GATE;
  }

  /** Is something wrong that the change explains? Returns the reason, or null. */
  private trouble(r: Rollout, now: number): string | null {
    const absent = new Set(r.absent);
    const shown = now - r.waveSince >= this.shownAfter();
    const counts = (n: string): boolean => {
      if (!this.bad(n, now)) return false;
      if (this.place.get(n)! > r.wave) return true; // unchanged: any trouble is background
      if (this.silent(n, now)) return shown || this.place.get(n)! !== r.wave;
      // A node may have been unwell before the change reached it. That says nothing about the change.
      return now - (this.arrived.get(n) ?? now) >= this.shownAfter() - this.timing.heartbeat;
    };
    const failed = (n: string) => counts(n) || this.reports.get(n)?.r.undid?.attempt === r.attempt;
    const share = (l: string[]) => l.length ? l.filter(failed).length / l.length : 0;
    const changed = this.changed(r).filter((n) => !absent.has(n));
    const rest = r.waves.slice(r.wave + 1).flat().filter((n) => !absent.has(n));
    const newest = r.waves[r.wave]!.filter((n) => !absent.has(n));
    for (const [group, label] of [[changed, 'changed nodes'], [newest, 'newest wave']] as const) {
      const count = group.filter(failed).length;
      if (count >= Math.min(2, group.length) && count > 0 && share(group) - share(rest) >= GATE) return `${count} of ${group.length} ${label} in trouble`;
    }
    const touched = new Set(changed.map((n) => this.cellOf.get(n)!));
    if (this.policy.cellGate) {
      // Load numbers may cover the last few beats, so failures from before the wave can still be in them.
      const isBad = (c: string) => now - Math.max(this.cellBad.get(c) ?? now, r.waveSince + 3 * this.timing.heartbeat) >= this.timing.sickFor;
      const untouched = [...this.cells.keys()].filter((c) => !touched.has(c));
      const hit = [...touched].filter(isBad);
      const elsewhere = untouched.length ? untouched.filter(isBad).length / untouched.length : 0;
      if (shown && hit.length / Math.max(1, touched.size) > elsewhere) return `users of ${hit.join(' ')} are failing`;
    }
    if (this.policy.headroom) {
      const cost = (l: string[]) => {
        const v = l.map((n) => this.reports.get(n)?.r).filter((x): x is Report => !!x && x.received > 0 && x.util > 0);
        return v.length ? v.reduce((a, x) => a + x.util, 0) / v.reduce((a, x) => a + x.received, 0) : null;
      };
      const mine = cost(changed.filter((n) => this.reports.get(n)?.r.version === r.version)), other = cost(rest);
      if (mine !== null && other !== null && now - r.waveSince >= this.timing.sickFor) {
        const worst = Math.max(...Object.values(r.usual).map((u) => u.util)) * (mine / other);
        if (worst > HEADROOM && mine > other * 1.05) return `a full cell would need ${Math.round(worst * 100)}% of its capacity`;
      }
    }
    return null;
  }

  status(): { rollout: Rollout | null; accepted: number } { return { rollout: this.disk.rollout, accepted: this.disk.accepted }; }
}

export const signBundle = (version: number, settings: Settings, author: Signer): Bundle => ({ version, settings, sig: author.sign(bundleBody({ version, settings })) });

// The part that runs beside the node program. It owns what the node runs, and can undo a change by itself.
import { bundleBody, directiveBody, spread, usable, validate, type Bundle, type Directive, type Settings, type Verifier } from './config.ts';
import { decide, type Health, type LocalRule, type PeerView, type UndoReason } from './evidence.ts';
import type { Timing } from './timing.ts';

/** Everything the agent must remember across a crash. Written before the change it describes takes effect. */
export interface Disk {
  /** Highest directive number seen. Lower ones are old and are ignored. */
  seq: number;
  phase: 'settled' | 'trial' | 'probation';
  version: number; previous: number; attempt: number;
  /** Times this agent restarted during the current trial. */
  boots: number;
  phaseSince: number;
  /** Roughly when the control plane last answered, kept during a trial so that a restart does not extend it. */
  heardAt: number;
  undid: { version: number; attempt: number; why: UndoReason | 'crash-loop'; at: number } | null;
  bundles: Bundle[];
}
/** One second of what the node program did. */
export interface Sample { received: number; served: number; util: number; up: boolean }
export interface Report {
  node: string; cell: string; version: number; previous: number; phase: Disk['phase']; attempt: number; seq: number;
  /** Settings this node could not use and replaced by its fallback. */
  replaced: string[];
  health: Health; up: boolean; received: number; util: number;
  undid: { version: number; attempt: number; why: string; ago: number } | null;
}
export interface Env {
  save(d: Disk): void;
  /** Switches the node program to these settings. */
  apply(s: Settings, version: number): void;
}
export interface AgentOptions { node: string; cell: string; rule: LocalRule; fallback?: boolean; timing: Timing; keys: { author: Verifier; control: Verifier } }

export const firstDisk = (b: Bundle): Disk => ({
  seq: 0, phase: 'settled', version: b.version, previous: b.version, attempt: 0, boots: 0, phaseSince: 0, heardAt: 0, undid: null, bundles: [b],
});

const WINDOW = 3;
/** Below this share of requests answered, a node counts as sick. */
export const WELL = 0.95;

export class Agent {
  disk: Disk;
  health: Health = 'ok';
  private readonly o: AgentOptions;
  private readonly env: Env;
  private lastHeard: number;
  private sickSince: number | null = null;
  private window: Sample[] = [];
  private readonly heard = new Map<string, { p: PeerView; at: number }>();
  /** The last directive accepted, whole. An exact repeat of it needs no second check. */
  private last = '';
  private replaced: string[] = [];

  /** Also the restart path: `disk` is whatever the last save left behind. */
  constructor(o: AgentOptions, env: Env, disk: Disk, now: number) {
    this.o = o; this.env = env; this.disk = disk; this.lastHeard = now;
    if (disk.phase === 'trial') {
      this.lastHeard = Math.min(now, disk.heardAt);
      this.save({ boots: disk.boots + 1 });
      // One restart can be bad luck. A second during the same trial is treated as the change's fault.
      if (disk.boots + 1 >= 2 && o.rule !== 'none') { this.undo('crash-loop', now); return; }
    }
    this.start();
  }

  /** Stored first. If storing fails, nothing has changed. */
  private save(change: Partial<Disk>): void {
    const next = { ...this.disk, ...change };
    this.env.save(next);
    this.disk = next;
  }
  private bundle(version: number): Bundle {
    const b = this.disk.bundles.find((x) => x.version === version);
    if (!b) throw new Error(`version ${version} is not stored on ${this.o.node}`);
    return b;
  }
  private start(): void {
    this.window = []; this.sickSince = null; this.health = 'ok';
    const wanted = this.bundle(this.disk.version).settings;
    const u = this.o.fallback ? usable(wanted, this.bundle(this.disk.previous).settings) : { settings: wanted, replaced: [] };
    this.replaced = u.replaced;
    this.env.apply(u.settings, this.disk.version);
  }

  /** An answer from the control plane. Returns whether it was accepted as genuine and current. */
  receive(d: Directive, b: Bundle | null, now: number): boolean {
    if (d.node !== this.o.node || d.seq < this.disk.seq) return false;
    const whole = directiveBody(d) + d.sig;
    if (whole !== this.last && !this.o.keys.control.verify(directiveBody(d), d.sig)) return false;
    const have = this.disk.bundles.some((x) => x.version === d.version);
    if (!have && (!b || b.version !== d.version || !this.o.keys.author.verify(bundleBody(b), b.sig) || validate(b.settings).length > 0)) return false;
    this.lastHeard = now;
    this.last = whole;
    if (this.disk.phase === 'trial' && now - this.disk.heardAt >= this.o.timing.silence) this.save({ heardAt: now });
    if (d.seq === this.disk.seq) return true;

    const { version, previous, phase, undid } = this.disk;
    // A stored version was checked when it came. Never replace it by what this message carries.
    const fresh = have ? null : b;
    // The way back is always an accepted version, also when a new change arrives on top of a trial.
    const safe = phase === 'trial' ? previous : version;
    const seen = { seq: d.seq };
    if (d.mode === 'trial') {
      if (undid?.attempt === d.attempt || (version === d.version && this.disk.attempt === d.attempt)) { this.save(seen); return true; }
      if (version === d.version && phase !== 'trial') { this.save({ ...seen, attempt: d.attempt }); return true; }
      this.change({ ...seen, phase: 'trial', version: d.version, previous: version === d.version ? previous : safe, attempt: d.attempt }, fresh, now);
    } else if (version === d.version && d.mode === 'seal') {
      this.save({ ...seen, attempt: d.attempt, undid: null, phase: 'settled', previous: version, phaseSince: now });
    } else if (version === d.version) {
      this.save({ ...seen, attempt: d.attempt, undid: null, ...(phase === 'trial' ? { phase: 'probation' as const, phaseSince: now } : {}) });
    } else {
      // Going back to where we came from needs no safety net. Anything else keeps the way back open.
      const back = d.version === previous || d.mode === 'seal';
      this.change({ ...seen, phase: back ? 'settled' : 'probation', version: d.version, previous: back ? d.version : safe, attempt: d.attempt }, fresh, now);
    }
    return true;
  }

  /** Records the way back first, then makes the change. A crash between the two is safe. */
  private change(to: Partial<Disk> & { version: number; previous: number }, b: Bundle | null, now: number): void {
    const all = b ? [...this.disk.bundles.filter((x) => x.version !== b.version), b] : this.disk.bundles;
    this.save({ ...to, boots: 0, phaseSince: now, heardAt: now, undid: null, bundles: all.filter((x) => x.version === to.version || x.version === to.previous) });
    this.start();
  }

  private undo(why: UndoReason | 'crash-loop', now: number): void {
    const { version, previous, attempt } = this.disk;
    this.save({ phase: 'settled', version: previous, boots: 0, phaseSince: now, undid: { version, attempt, why, at: now } });
    this.start();
  }

  hears(now: number): boolean { return now - this.lastHeard < this.o.timing.silence; }

  /** Once per heartbeat: take in what the node program did and what other nodes say, then decide. */
  tick(sample: Sample, peers: PeerView[], now: number): void {
    this.window.push(sample);
    if (this.window.length > WINDOW) this.window.shift();
    const got = this.window.reduce((n, s) => n + s.received, 0);
    const served = this.window.reduce((n, s) => n + s.served, 0);
    this.health = !sample.up || (got > 0 && served / got < WELL) ? 'sick' : got > 0 ? 'ok' : 'idle';
    if (this.health !== 'sick') this.sickSince = null;
    else this.sickSince ??= now;

    const d = this.disk;
    if (d.phase === 'probation' && now - d.phaseSince >= this.o.timing.probation) { this.save({ phase: 'settled', phaseSince: now }); return; }
    // Answers from before a trouble say nothing about it, so nothing needs remembering while all is well.
    if (d.phase === 'settled' || (this.sickSince === null && this.hears(now))) { this.heard.clear(); return; }
    for (const p of peers) if (p.node !== this.o.node) this.heard.set(p.node, { p, at: now });
    for (const [k, h] of this.heard) if (now - h.at > this.o.timing.memory) this.heard.delete(k);
    const v = decide(this.o.rule, {
      phase: d.phase, version: d.version, previous: d.previous, serving: this.health === 'ok', silentFor: now - this.lastHeard,
      sickFor: this.sickSince === null ? -1 : now - this.sickSince,
      peers: [...this.heard.values()].map((h) => ({ ...h.p, age: now - h.at })), turn: spread(`${this.o.node}/${d.version}`),
    }, this.o.timing);
    if (v.act === 'undo') this.undo(v.why, now);
  }

  view(now: number): PeerView {
    const { version, undid } = this.disk;
    return { node: this.o.node, version, health: this.health, hears: this.hears(now), undid: undid?.version ?? null, undidFor: undid ? now - undid.at : 0 };
  }
  report(now: number): Report {
    const { version, previous, phase, attempt, undid } = this.disk;
    const last = this.window.at(-1);
    return {
      node: this.o.node, cell: this.o.cell, version, previous, phase, attempt, seq: this.disk.seq, replaced: this.replaced, health: this.health, up: last?.up ?? true,
      received: last?.received ?? 0, util: last?.util ?? 0,
      undid: undid && { version: undid.version, attempt: undid.attempt, why: undid.why, ago: now - undid.at },
    };
  }
}

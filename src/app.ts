// The node program that the configuration controls. The same model answers simulated and real requests.
import type { Settings } from './config.ts';

/** Things that happen to a node from outside, not because of its configuration. */
export interface World { attack: boolean; dependencyDown: boolean }
export const CALM: World = { attack: false, dependencyDown: false };

export const RULE_ROOM = 200;
/** Requests per second one node can serve at inspection depth 1. */
export const NODE_CAPACITY = 100;
export const costOf = (s: Settings): number => 1 + (s.inspectDepth - 1) * 0.5;

export class App {
  up = false;
  settings: Settings | null = null;
  private since = 0;
  leakSeconds: number;
  constructor(leakSeconds = 90) { this.leakSeconds = leakSeconds; }

  /** Starts with these settings. Returns false if the program crashed doing so. */
  load(s: Settings, now: number): boolean {
    this.settings = s;
    this.since = now;
    this.up = s.rules <= RULE_ROOM;
    return this.up;
  }

  capacity(): number { return this.settings ? NODE_CAPACITY / costOf(this.settings) : 0; }

  /** Is this destination reachable as far as the node's own configuration is concerned? */
  reach(dest: 'origin' | 'control' | 'peers', now: number): boolean {
    const s = this.settings;
    if (!s) return true;
    if (!s.egress.includes(dest)) return false;
    return dest === 'peers' || s.certNotAfter === null || now < s.certNotAfter;
  }

  /** Share of requests this node answers properly when it has spare capacity. */
  quality(now: number, world: World): number {
    const s = this.settings;
    if (!this.up || !s) return 0;
    if (!this.reach('origin', now)) return 0;
    let q = s.blockPrefix === '' ? 0 : 1;
    if (s.bodyBufferKb > 256) {
      const over = (now - this.since) / 1000 - this.leakSeconds;
      if (over > 0) q *= Math.max(0.2, 1 - over / (this.leakSeconds * 2 / 3));
    }
    if (world.attack && !s.attackFilter) q *= 0.6;
    if (world.dependencyDown) q *= 0.5;
    return q;
  }
}

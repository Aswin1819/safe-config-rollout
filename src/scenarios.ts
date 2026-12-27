// The changes and faults every policy faces. `harmful` is known to the judge only, never to a policy.
import { BASE, type Settings } from './config.ts';
import type { Lane } from './controller.ts';

export type Fault =
  | { kind: 'control-down'; from: number; to: number }
  | { kind: 'control-down-at-wave'; wave: number; lasts: number }
  | { kind: 'cells-cut-at-wave'; wave: number; lasts: number; cells: number }
  | { kind: 'attack'; from: number; to: number }
  | { kind: 'dependency'; from: number; to: number }
  | { kind: 'dependency-at-wave'; wave: number; lasts: number }
  /** The changed nodes themselves overload the control plane, so nobody can reach it. */
  | { kind: 'control-overloaded-by-change' };

export interface Scenario {
  key: string; name: string; group: 'harmful' | 'good';
  change: (s: Settings, now: number) => Settings;
  lane?: Lane; faults?: Fault[];
  /** Half the cells already have uplink group a out of service, for a reason the configuration does not know. */
  uplinkAOut?: boolean;
}
const S = 1000;
const set = (c: Partial<Settings>) => (s: Settings): Settings => ({ ...s, ...c });

export const RELEASE_AT = 20 * S;
export const SCENARIOS: Scenario[] = [
  { key: 'crash', name: 'Crash on load', group: 'harmful', change: set({ rules: 240 }) },
  { key: 'empty', name: 'Empty value read as "all"', group: 'harmful', change: set({ blockPrefix: '' }) },
  { key: 'leak', name: 'Slow leak, sick after 90 s', group: 'harmful', change: set({ bodyBufferKb: 512 }) },
  { key: 'overload', name: 'Harmful only when a whole cell has it', group: 'harmful', change: set({ inspectDepth: 5 }) },
  { key: 'uplinks', name: 'Harmful only together with earlier work', group: 'harmful', change: set({ drain: ['b'] }), uplinkAOut: true },
  { key: 'cut', name: 'Cuts nodes off from users and control', group: 'harmful', change: set({ egress: ['peers'] }) },
  { key: 'cut-all', name: 'Cuts nodes off from everything', group: 'harmful', change: set({ egress: [] }) },
  { key: 'cut-control', name: 'Cuts nodes off from control only', group: 'harmful', change: set({ egress: ['origin', 'peers'] }) },
  { key: 'expiry', name: 'Fine at first, then all cut off at once', group: 'harmful', change: (s, now) => ({ ...s, certNotAfter: now + 240 * S }) },
  { key: 'control-gone', name: 'Empty value, control plane dies in the first wave', group: 'harmful', change: set({ blockPrefix: '' }), faults: [{ kind: 'control-down-at-wave', wave: 0, lasts: 300 * S }] },
  { key: 'kills-control', name: 'Changed nodes overload the control plane', group: 'harmful', change: set({ bodyBufferKb: 128 }), faults: [{ kind: 'control-overloaded-by-change' }] },

  { key: 'good', name: 'Good change, no fault', group: 'good', change: set({ rules: 80 }) },
  { key: 'good-emergency', name: 'Good change, emergency lane', group: 'good', change: set({ rules: 80 }), lane: 'emergency' },
  { key: 'good-control-2m', name: 'Good change, control plane down 2 min', group: 'good', change: set({ rules: 80 }), faults: [{ kind: 'control-down-at-wave', wave: 2, lasts: 120 * S }] },
  { key: 'good-control-7m', name: 'Good change, control plane down 7 min', group: 'good', change: set({ rules: 80 }), faults: [{ kind: 'control-down-at-wave', wave: 2, lasts: 420 * S }] },
  { key: 'good-partition', name: 'Good change, some cells cut off 2 min', group: 'good', change: set({ rules: 80 }), faults: [{ kind: 'cells-cut-at-wave', wave: 2, lasts: 120 * S, cells: 3 }] },
  { key: 'good-dependency', name: 'Good change, unrelated outage 1 min', group: 'good', change: set({ rules: 80 }), faults: [{ kind: 'dependency-at-wave', wave: 2, lasts: 60 * S }] },
  { key: 'good-both', name: 'Good change accepted, then unrelated outage while control is down', group: 'good', change: set({ rules: 80 }), faults: [{ kind: 'control-down', from: 300 * S, to: 480 * S }, { kind: 'dependency', from: 320 * S, to: 440 * S }] },
  { key: 'fix-both', name: 'Urgent fix accepted, then unrelated outage while control is down', group: 'good', change: set({ attackFilter: true }), lane: 'emergency', faults: [{ kind: 'attack', from: 0, to: 1e12 }, { kind: 'control-down', from: 300 * S, to: 480 * S }, { kind: 'dependency', from: 320 * S, to: 380 * S }] },
  { key: 'fix', name: 'Urgent fix for an attack, then control plane down 4 min', group: 'good', change: set({ attackFilter: true }), lane: 'emergency', faults: [{ kind: 'attack', from: 0, to: 1e12 }, { kind: 'control-down-at-wave', wave: 1, lasts: 240 * S }] },
];
export const scenario = (key: string): Scenario => {
  const s = SCENARIOS.find((x) => x.key === key);
  if (!s) throw new Error(`no scenario ${key}`);
  return s;
};
export { BASE };

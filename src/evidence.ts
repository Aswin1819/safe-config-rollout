// The decision a node takes alone when it cannot rely on the control plane.
// It is a pure function so that every branch can be tested and argued about.
import type { Timing } from './timing.ts';

/** idle: no requests to judge by. It proves nothing about a change, in either direction. */
export type Health = 'ok' | 'sick' | 'idle';
/** What one node tells another when asked. */
export interface PeerView {
  node: string; version: number; health: Health;
  /** Has it heard from the control plane recently? */
  hears: boolean;
  /** Version it undid by itself, and for how long it has run without it. */
  undid: number | null; undidFor: number;
}
export interface Heard extends PeerView { /** How long ago it said so. */ age: number }
export interface Situation {
  phase: 'settled' | 'trial' | 'probation';
  version: number; previous: number;
  serving: boolean; silentFor: number; sickFor: number;
  peers: Heard[];
  /** This node's place in the queue of nodes that must guess, 0 to 1. */
  turn: number;
}
/**
 * none: never act alone.
 * timer: undo a trial when its lease ends ("commit confirmed").
 * watchdog: timer, and also undo when both sick and cut off, during a trial or after acceptance.
 * compare: ask nodes with and without the change whether it is really to blame.
 */
export type LocalRule = 'none' | 'timer' | 'watchdog' | 'compare';
export type Verdict = { act: 'stay' } | { act: 'undo'; why: UndoReason };
export type UndoReason =
  | 'lease' // the timer ran out, no questions asked
  | 'sick-and-cut-off' // in trouble, with nobody to ask for help
  | 'sick-here-only' // nodes without the change are well
  | 'only-we-are-cut-off' // nodes without the change still hear the control plane
  | 'isolated' // nobody can be asked
  | 'hold-limit' // argued long enough
  | 'peer-got-better' // a node that undid this change recovered
  | 'my-turn'; // somebody has to try first

const STAY: Verdict = { act: 'stay' };
const undo = (why: UndoReason): Verdict => ({ act: 'undo', why });

export function decide(rule: LocalRule, s: Situation, t: Timing): Verdict {
  if (rule === 'none' || s.phase === 'settled') return STAY;

  const sick = s.sickFor >= t.sickFor;
  const silent = s.silentFor >= t.silence;
  if (rule !== 'compare') {
    if (s.phase === 'trial' && s.silentFor >= t.lease) return undo('lease');
    return rule === 'watchdog' && sick && silent ? undo('sick-and-cut-off') : STAY;
  }
  const mostly = (l: Heard[], h: Health) => {
    const judged = l.filter((p) => p.health !== 'idle');
    return judged.length > 0 && judged.filter((p) => p.health === h).length * 2 > judged.length;
  };

  // What others said before this trouble could be seen says nothing about it. Only newer answers count.
  const since = (symptom: number) => s.peers.filter((p) => p.age <= symptom);
  const split = (l: Heard[]) => ({ with_: l.filter((p) => p.version === s.version), without: l.filter((p) => p.version !== s.version) });

  if (s.phase === 'trial') {
    // Sick while others are fine: no reason to wait for permission.
    const { with_, without } = split(since(s.sickFor - t.sickFor));
    if (sick && silent && s.sickFor >= t.sickFor * 2 && with_.length + without.length === 0) return undo('isolated');
    if (sick && mostly(without, 'ok') && !mostly(with_, 'ok')) return undo('sick-here-only');
    if (s.silentFor < t.lease) return STAY;
    const now = split(since(s.silentFor - t.silence));
    if (now.with_.length + now.without.length === 0) return undo('isolated');
    const withHears = now.with_.some((p) => p.hears);
    if (!withHears && now.without.some((p) => p.hears)) return undo('only-we-are-cut-off');
    // Everyone has the change and nobody hears anything. One node after another goes back, to create a comparison.
    if (now.without.length === 0 && !withHears) return s.silentFor >= t.lease + s.turn * t.turns ? undo('my-turn') : STAY;
    // Nobody hears the control plane, with or without the change: it is probably down. Hold, but not for ever,
    // unless undoing would bring back something visibly worse.
    if (s.silentFor >= t.holdCap && !(!sick && s.serving && mostly(now.without, 'sick'))) return undo('hold-limit');
    return STAY;
  }

  // Probation: the change was accepted. Silence alone is never a reason to undo it.
  if (!sick || !silent) return STAY;
  const { with_, without } = split(since(s.sickFor - t.sickFor));
  if (with_.length + without.length === 0) return s.sickFor >= t.sickFor * 2 ? undo('isolated') : STAY;
  const older = without.filter((p) => p.version === s.previous);
  const tried = older.filter((p) => p.undid === s.version && p.undidFor >= t.settle);
  if (tried.some((p) => p.health === 'ok')) return undo('peer-got-better');
  if (older.some((p) => p.undid === null && p.health === 'ok')) return undo('sick-here-only');
  if (tried.some((p) => p.health === 'sick')) return STAY; // it was tried and did not help, so the change is not the cause
  return s.sickFor >= t.sickFor + s.turn * t.turns ? undo('my-turn') : STAY;
}

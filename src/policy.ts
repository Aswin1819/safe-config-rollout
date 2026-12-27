// The rollout policies compared, from weak to strong. Most steps add one thing. Two add more: cells-timer changes the order and
// adds the cell check, and full adds comparison, forecast and mixture check. `node experiments/sims.ts ablation` takes those apart.
import type { LocalRule } from './evidence.ts';

export interface Policy {
  key: string; name: string;
  /** Who gets the change first: everybody, a growing random share, or whole cells one after another. */
  order: 'all' | 'percent' | 'cell';
  rollback: 'manual' | 'auto';
  local: LocalRule;
  /** When a node's trial ends: once its own wave has passed, or only when the whole rollout has. */
  confirm: 'wave' | 'end';
  /** Judge changed cells as a whole, not only changed nodes. */
  cellGate: boolean;
  /** Predict from the first nodes whether a full cell could carry its load. */
  headroom: boolean;
  /** Refuse changes unless every mix of versions the nodes could end up in still carries the load. */
  mixture: boolean;
  /** Nodes replace values they know they cannot use, and say so. Off in the main comparison, because any policy could have it. */
  fallback?: boolean;
  /** Multiplier on the bake time, set by tuning. */
  bake: number;
}
const simple = { local: 'none', confirm: 'wave', cellGate: false, headroom: false, mixture: false, bake: 1 } as const;
export const POLICIES: Policy[] = [
  { key: 'push', name: 'Push to all', order: 'all', rollback: 'manual', ...simple },
  { key: 'canary-manual', name: 'Canary, manual rollback', order: 'percent', rollback: 'manual', ...simple },
  { key: 'canary-auto', name: 'Canary, automatic rollback', order: 'percent', rollback: 'auto', ...simple },
  { key: 'canary-timer', name: 'Canary, automatic rollback, undo timer', order: 'percent', rollback: 'auto', ...simple, local: 'timer' },
  { key: 'cells-timer', name: 'Cell by cell, cell check, undo timer', order: 'cell', rollback: 'auto', ...simple, local: 'timer', cellGate: true },
  { key: 'cells-watchdog', name: 'Same, plus undo when sick and cut off', order: 'cell', rollback: 'auto', ...simple, local: 'watchdog', cellGate: true },
  { key: 'full', name: 'This design', order: 'cell', rollback: 'auto', ...simple, local: 'compare', cellGate: true, headroom: true, mixture: true },
];
export const policy = (key: string): Policy => {
  const p = POLICIES.find((x) => x.key === key);
  if (!p) throw new Error(`no policy ${key}`);
  return p;
};

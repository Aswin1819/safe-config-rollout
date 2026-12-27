// Questions about the fleet as a whole that no single node can answer.
import type { Settings } from './config.ts';
import { NODE_CAPACITY } from './app.ts';

export interface NodeInfo { node: string; cell: string; uplink: string }

/** Settings a node may be running now or could switch to by itself. */
export interface Possible { info: NodeInfo; outOfService: boolean; settings: Settings[] }

/**
 * The least capacity a cell can end up with, whichever version each node lands on. Nodes choose independently,
 * and one node's choice never raises another's capacity, so taking the worst case per node is exact, not a guess.
 */
export function worstCapacity(nodes: Possible[]): number {
  let sum = 0;
  for (const n of nodes) {
    if (n.outOfService) continue;
    if (n.settings.every((s) => !s.drain.includes(n.info.uplink))) sum += NODE_CAPACITY;
  }
  return sum;
}
export const MARGIN = 1.1;
/** Cells that could end below what they need, and lower than they would `without` the change. A cell that is short anyway is no reason to hold back. */
export function unsafeCells(nodes: Possible[], without: Possible[], demand: Map<string, number>): string[] {
  const before = Map.groupBy(without, (n) => n.info.cell);
  return [...Map.groupBy(nodes, (n) => n.info.cell)].filter(([c, l]) => {
    const worst = worstCapacity(l);
    return worst < (demand.get(c) ?? 0) * MARGIN && worst < worstCapacity(before.get(c)!);
  }).map(([c]) => c);
}

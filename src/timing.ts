// Every duration in one place, in milliseconds. The real-process runs scale all of them by one factor.
export interface Timing {
  heartbeat: number;
  /** No answer for this long counts as silence. */
  silence: number;
  /** A node must look sick for this long before anyone acts on it. */
  sickFor: number;
  /** A trial not renewed for this long ends (the dead-man timer). */
  lease: number;
  /** Longest a node may keep an unconfirmed change by arguing that the control plane is down. */
  holdCap: number;
  /** How long after acceptance a node may still undo a change alone. */
  probation: number;
  /** Nodes that must guess take turns, spread over this long, so the first ones serve as a test. */
  turns: number;
  /** How long a node remembers what another one said. */
  memory: number;
  /** How long an undone node must run before others trust what it shows. */
  settle: number;
  /** Watch each wave this long before the next. */
  bake: number;
  /** Pause for a person to notice, decide and act. An assumption, and a kind one. */
  human: number;
}
export const TIMING: Timing = {
  heartbeat: 1_000, silence: 5_000, sickFor: 3_000, lease: 30_000, holdCap: 300_000, probation: 1_800_000,
  turns: 60_000, memory: 10_000, settle: 6_000, bake: 30_000, human: 300_000,
};
export const scale = (t: Timing, by: number): Timing =>
  Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v * by])) as unknown as Timing;

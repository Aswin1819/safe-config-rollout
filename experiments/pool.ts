// Runs many simulations on a few threads. Order of results equals order of plans.
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { policy, type Policy } from '../src/policy.ts';
import { scenario, type Scenario } from '../src/scenarios.ts';
import { simulate, type Outcome, type SimOptions } from '../src/sim.ts';
import { TIMING, type Timing } from '../src/timing.ts';

/** A plan in plain data, so that it can be sent to a thread and written to a result file. */
export interface Job {
  policy: string; scenario: string; seed: number;
  /** Length of the control plane outage in seconds, where the scenario has one. */
  outage?: number;
  change?: Partial<Policy>; timing?: Partial<Timing>; withhold?: boolean;
  options?: Pick<SimOptions, 'cells' | 'perCell' | 'loss' | 'load' | 'peersAsked' | 'timeline' | 'until'>;
}
const withOutage = (s: Scenario, outage?: number): Scenario => outage === undefined ? s
  : { ...s, faults: (s.faults ?? []).map((f) => f.kind === 'control-down-at-wave' ? { ...f, lasts: outage * 1000 } : f) };
export const run = (j: Job): Outcome => simulate({
  policy: { ...policy(j.policy), ...j.change }, scenario: withOutage(scenario(j.scenario), j.outage), seed: j.seed,
  timing: { ...TIMING, ...j.timing }, ...(j.withhold ? { withhold: true } : {}), ...j.options,
});

if (!isMainThread && workerData?.pool) {
  parentPort!.on('message', (m: { i: number; job: Job } | null) => {
    if (m === null) process.exit(0);
    parentPort!.postMessage({ i: m.i, out: run(m.job) });
  });
}

export function runAll(jobs: Job[], threads = Math.min(6, availableParallelism() - 1)): Promise<Outcome[]> {
  return new Promise((resolve, reject) => {
    const out: Outcome[] = new Array(jobs.length);
    let next = 0, done = 0;
    for (let k = 0; k < Math.min(threads, jobs.length); k++) {
      const w = new Worker(new URL(import.meta.url), { workerData: { pool: true } });
      const give = () => { if (next < jobs.length) { w.postMessage({ i: next, job: jobs[next] }); next++; } else w.postMessage(null); };
      w.on('message', (m: { i: number; out: Outcome }) => { out[m.i] = m.out; if (++done === jobs.length) resolve(out); give(); });
      w.on('error', reject);
      give();
    }
  });
}

// Runs the same scenarios with real processes and in the simulator, side by side.
//   node experiments/real.ts [--policy a,b] [--scenario a,b] [--repeats 3] [--scale 0.1] [--out results/real.json] [--resume] [--no-fsync]
// Results of other policies and scenarios already in the file are kept, so a long set can be done in parts.
// --resume also keeps the runs of the chosen ones and does only what is missing, for when this process itself died.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { policy } from '../src/policy.ts';
import { runReal, type RealOutcome } from '../src/real/run.ts';
import { scenario } from '../src/scenarios.ts';
import { simulate, type Outcome } from '../src/sim.ts';
import { TIMING } from '../src/timing.ts';
import { tuned } from './sims.ts';

/** Simulated seconds until nothing changes any more, found with the simulator, plus a little. */
const UNTIL: Record<string, number> = { empty: 42, 'cut-all': 68, expiry: 310, uplinks: 90, good: 148, fix: 303, 'fix-both': 510 };
const OTHER: Record<string, number> = { 'uplinks/full': 35, 'cut-all/cells-timer': 345 };
const TRIES = 4;
/** Not used anywhere else. Seeds 1 to 3 served to build the real-process runner. */
const FIRST_SEED = 401;

const { values: a } = parseArgs({
  allowNegative: true,
  options: {
    fsync: { type: 'boolean', default: true },
    policy: { type: 'string', default: 'cells-timer,cells-watchdog,full' }, scenario: { type: 'string', default: Object.keys(UNTIL).join(',') },
    repeats: { type: 'string', default: '3' }, scale: { type: 'string', default: '0.1' }, out: { type: 'string', default: 'results/real.json' }, resume: { type: 'boolean', default: false },
  },
});
interface Rejection { seed: number; reasons: string[] }
interface Cell { policy: string; scenario: string; untilSeconds: number; scale: number; fsync: boolean; date: string; real: RealOutcome[]; simulated: Omit<Outcome, 'timeline'>[]; rejected: Rejection[] }
const policies = a.policy.split(',').map(policy), scenarios = a.scenario.split(',').map(scenario);
const repeats = Number(a.repeats), scale = Number(a.scale), SIZE = { cells: 5, perCell: 8, peersAsked: 2 };
const file = fileURLToPath(new URL(`../${a.out}`, import.meta.url));

const done = new Map<string, Cell>();
if (existsSync(file)) for (const c of (JSON.parse(readFileSync(file, 'utf8')) as { cells: Cell[] }).cells) done.set(`${c.scenario}/${c.policy}`, c);
const write = (): void => {
  const cells = [...done.values()], sum = (f: (c: Cell) => number) => cells.reduce((n, c) => n + f(c), 0);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({
    date: new Date().toISOString(),
    machine: { cpu: cpus()[0]!.model.trim(), threads: cpus().length, ramGb: Math.round(totalmem() / 2 ** 30), node: process.version },
    fleet: { ...SIZE, hostProcesses: 2 },
    runs: { counted: sum((c) => c.real.length), rejected: sum((c) => c.rejected.length) },
    cells,
  }, null, 1)}\n`);
};
const line = (o: Omit<Outcome, 'controlLostSeconds' | 'timeline'>): string =>
  `out ${o.outageSeconds.toFixed(1)} cells ${o.worstCells.toFixed(1)} reach ${o.reached.toFixed(2)} rest ${o.restoreSeconds?.toFixed(0) ?? '-'} `
  + `del ${o.deliveredSeconds?.toFixed(0) ?? '-'} undos ${JSON.stringify(o.undoReasons)} ${o.final} v${o.versionsAtEnd} stranded ${o.stranded.toFixed(2)} ${o.why}`;

/** Runs made in another way must not end up in the same group. */
const same = (c: Cell | undefined, until?: number): boolean => c?.scale === scale && c.fsync === a.fsync && c.untilSeconds === until;
const began = Date.now(), fresh = new Set<string>(), total = repeats * policies.length * scenarios.length;
let n = 0;
// Repeats on the outside: if the set is stopped early, every combination has about the same number of runs.
for (let seed = FIRST_SEED; seed < FIRST_SEED + repeats; seed++) for (const s of scenarios) for (const p of policies) {
  const key = `${s.key}/${p.key}`, untilSeconds = OTHER[key] ?? UNTIL[s.key];
  if (untilSeconds === undefined) throw new Error(`no length set for scenario ${s.key}`);
  if (!fresh.has(key) && !(a.resume && same(done.get(key), untilSeconds))) done.set(key, { policy: p.key, scenario: s.key, untilSeconds, scale, fsync: a.fsync, date: new Date().toISOString(), real: [], simulated: [], rejected: [] });
  fresh.add(key);
  // Real and simulated runs get the tuned settings of the main comparison.
  const t = tuned(p.key), cell = done.get(key)!, options = { policy: { ...p, ...t.change }, scenario: s, seed, ...SIZE, timing: { ...TIMING, ...t.timing }, until: untilSeconds * 1000 };
  const tried = () => cell.rejected.filter((r) => r.seed === seed).length;
  n++;
  if (cell.real.some((r) => r.seed === seed) || tried() >= TRIES) continue;
  const sim = simulate(options);
  if (!cell.simulated.some((r) => r.seed === seed)) cell.simulated.push(sim);
  console.log(`[${n}/${total} ${Math.round((Date.now() - began) / 1000)} s] ${key} seed ${seed}\n   sim  ${line(sim)}`);
  while (tried() < TRIES) {
    // Written down first, so that a death of this process is on record too.
    const attempt: Rejection = { seed, reasons: ['the runner died'] };
    cell.rejected.push(attempt);
    write();
    let reasons: string[], out: RealOutcome | null = null;
    try { out = await runReal({ ...options, scale, fsync: a.fsync }); reasons = out.invalid; } catch (e) { reasons = [`failed: ${(e as NodeJS.ErrnoException).code ?? (e as Error).name}`]; console.error(e); }
    if (out && reasons.length === 0) {
      cell.rejected.pop(); cell.real.push(out); write();
      console.log(`   real ${line(out)} (${out.requests} requests, ${out.unanswered} unanswered, stall ${out.stallMs} ms)`);
      break;
    }
    attempt.reasons = reasons;
    write();
    console.log(`   rejected: ${reasons.join('; ')}`);
  }
}
console.log(`finished in ${Math.round((Date.now() - began) / 1000)} s`);

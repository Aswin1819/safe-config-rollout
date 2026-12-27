// Every published number from the simulator. Usage: node experiments/sims.ts <tune|compare|silence|speed|ablation|fallback|scale|chaos>
import { cpus, totalmem } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { chaos, type ChaosResult } from '../src/chaos.ts';
import { POLICIES, policy, type Policy } from '../src/policy.ts';
import { SCENARIOS } from '../src/scenarios.ts';
import type { Outcome } from '../src/sim.ts';
import type { Timing } from '../src/timing.ts';
import { runAll, type Job } from './pool.ts';

/** Seeds for tuning and for published results never overlap. Seeds 1 to 12 were used while designing and in tests, and are in neither. */
export const TUNE_SEEDS = [101, 102, 103], SEEDS = Array.from({ length: 10 }, (_, i) => 201 + i);
export const mean = (l: number[]): number => l.reduce((a, b) => a + b, 0) / l.length;
export interface Row {
  policy: string; scenario: string; runs: number;
  outage: number; outageMin: number; outageMax: number; worstCells: number; reached: number;
  /** Median over runs that recovered, and how many did not. */
  restore: number | null; neverRestored: number; delivered: number | null; deliveredRuns: number;
  localUndos: number; controlLost: number; stranded: number; split: number; finals: Record<string, number>; reasons: Record<string, number>;
}
const median = (l: number[]): number | null => l.length ? [...l].sort((a, b) => a - b)[Math.floor((l.length - 1) / 2)]! : null;
const count = (l: string[]): Record<string, number> => Object.fromEntries([...Map.groupBy(l, (x) => x)].map(([k, v]) => [k, v.length]));
export function row(o: Outcome[]): Row {
  const out = o.map((x) => x.outageSeconds), ok = o.filter((x) => x.restoreSeconds !== null), got = o.filter((x) => x.deliveredSeconds !== null);
  const reasons: Record<string, number> = {};
  for (const x of o) for (const [k, v] of Object.entries(x.undoReasons)) reasons[k] = (reasons[k] ?? 0) + v / o.length;
  return {
    policy: o[0]!.policy, scenario: o[0]!.scenario, runs: o.length, outage: mean(out), outageMin: Math.min(...out), outageMax: Math.max(...out),
    worstCells: Math.max(...o.map((x) => x.worstCells)), reached: Math.max(...o.map((x) => x.reached)),
    restore: median(ok.map((x) => x.restoreSeconds!)), neverRestored: o.length - ok.length,
    delivered: median(got.map((x) => x.deliveredSeconds!)), deliveredRuns: got.length, localUndos: mean(o.map((x) => x.localUndos)),
    controlLost: mean(o.map((x) => x.controlLostSeconds)), stranded: mean(o.map((x) => x.stranded)), split: o.filter((x) => x.versionsAtEnd > 1).length,
    finals: count(o.map((x) => x.final)), reasons,
  };
}
const machine = { cpu: cpus()[0]!.model.trim(), threads: cpus().length, memoryGB: Math.round(totalmem() / 2 ** 30 * 10) / 10, node: process.version };
const save = (name: string, data: object): void => {
  mkdirSync('results', { recursive: true });
  writeFileSync(`results/${name}.json`, JSON.stringify({ date: new Date().toISOString().slice(0, 10), machine, ...data }, (_k, v) => typeof v === 'number' ? Math.round(v * 1000) / 1000 : v, 1));
};
async function rows(jobs: Job[], per: number): Promise<Row[]> {
  const o = await runAll(jobs);
  return Array.from({ length: jobs.length / per }, (_, i) => row(o.slice(i * per, (i + 1) * per)));
}
interface Tuned { timer: { lease: number; confirm: Policy['confirm'] }; watchdog: Tuned['timer']; full: { lease: number; confirm: Policy['confirm']; turns: number } }
/** Settings chosen by `tune`, used by everything else. */
export function tuned(key: string): Pick<Job, 'timing' | 'change'> {
  if (!existsSync('results/tuned.json')) throw new Error('run tune first');
  const t = (JSON.parse(readFileSync('results/tuned.json', 'utf8')) as { chosen: Tuned }).chosen;
  const c = policy(key).local === 'timer' ? t.timer : policy(key).local === 'watchdog' ? t.watchdog : key === 'full' ? t.full : null;
  if (!c) return {};
  return { timing: { lease: c.lease, ...('turns' in c ? { turns: c.turns as number } : {}) }, change: { confirm: c.confirm } };
}
const keys = SCENARIOS.map((s) => s.key);

const what: Record<string, () => Promise<void>> = {
  async tune() {
    const grid: { policy: string; timing: Partial<Timing>; change: Partial<Policy> }[] = [];
    for (const p of ['cells-timer', 'cells-watchdog', 'full']) for (const lease of [15_000, 30_000, 60_000, 120_000, 300_000]) for (const confirm of ['wave', 'end'] as const) {
      for (const turns of p === 'full' ? [30_000, 60_000, 120_000] : [0]) grid.push({ policy: p, timing: { lease, ...(turns ? { turns } : {}) }, change: { confirm } });
    }
    const o = await runAll(grid.flatMap((g) => keys.flatMap((scenario) => TUNE_SEEDS.map((seed) => ({ ...g, scenario, seed })))));
    const per = keys.length * TUNE_SEEDS.length;
    // One number to choose by: outage seconds summed over all scenarios, plus a tenth of the seconds the control plane was unreachable.
    const tried = grid.map((g, i) => { const l = o.slice(i * per, (i + 1) * per); return { ...g, score: (l.reduce((a, x) => a + x.outageSeconds + 0.1 * x.controlLostSeconds, 0)) / TUNE_SEEDS.length }; });
    const best = (p: string) => { const b = tried.filter((x) => x.policy === p).sort((a, b) => a.score - b.score)[0]!; return { ...b.timing, ...b.change }; };
    save('tuned', { seeds: TUNE_SEEDS, chosen: { timer: best('cells-timer'), watchdog: best('cells-watchdog'), full: best('full') }, tried });
    for (const t of tried) console.log(t.policy.padEnd(16), JSON.stringify(t.timing), t.change.confirm, t.score.toFixed(1));
  },
  async compare() {
    const base = keys.map((scenario) => SEEDS.map((seed) => ({ policy: 'push', scenario, seed, withhold: true })));
    const jobs = keys.flatMap((scenario) => POLICIES.flatMap((p) => SEEDS.map((seed) => ({ policy: p.key, scenario, seed, ...tuned(p.key) }))));
    const [withheld, r] = [await rows(base.flat(), SEEDS.length), await rows(jobs, SEEDS.length)];
    save('compare', { seeds: SEEDS, fleet: '200 nodes, 10 cells', windowSeconds: 700, withheld, rows: r });
    print(r);
  },
  /** The central trade-off: how each local rule copes as the timer and the control plane outage vary. */
  async silence() {
    const rules = [
      ...[15, 30, 60, 120, 300].map((s) => ({ label: `timer ${s} s`, policy: 'cells-timer', timing: { lease: s * 1000 } })),
      { label: 'watchdog', policy: 'cells-watchdog', ...tuned('cells-watchdog') },
      { label: 'only if sick (no timer)', policy: 'cells-watchdog', timing: { lease: 1e12 } },
      { label: 'this design', policy: 'full', ...tuned('full') },
    ];
    const outages = [30, 60, 120, 240, 400];
    const cells = [
      ...outages.map((outage) => ({ scenario: 'fix', outage })), ...outages.map((outage) => ({ scenario: 'good-control-2m', outage })),
      { scenario: 'cut' }, { scenario: 'cut-control' }, { scenario: 'expiry' }, { scenario: 'kills-control' }, { scenario: 'fix-both' },
    ];
    const jobs = rules.flatMap(({ label: _l, ...r }) => cells.flatMap((c) => SEEDS.map((seed) => ({ ...r, ...c, seed }))));
    const r = await rows(jobs, SEEDS.length);
    save('silence', { seeds: SEEDS, rows: r.map((x, i) => ({ rule: rules[Math.floor(i / cells.length)]!.label, outageLength: (cells[i % cells.length] as { outage?: number }).outage ?? null, ...x })) });
    print(r);
  },
  /** What watching longer costs in speed and buys in containment. */
  async speed() {
    const bakes = [1 / 6, 1 / 3, 2 / 3, 1, 2, 4];
    const jobs = ['cells-watchdog', 'full'].flatMap((p) => bakes.flatMap((bake) => ['good', 'leak', 'overload', 'empty'].flatMap((scenario) => SEEDS.map((seed) => {
      const t = tuned(p); return { policy: p, scenario, seed, ...t, change: { ...t.change, bake } };
    }))));
    const r = await rows(jobs, SEEDS.length);
    save('speed', { seeds: SEEDS, rows: r.map((x, i) => ({ bakeSeconds: bakes[Math.floor(i / 4) % bakes.length]! * 30, ...x })) });
    print(r);
  },
  async ablation() {
    const parts: { label: string; change: Partial<Policy> }[] = [
      { label: 'complete', change: {} }, { label: 'without asking peers (watchdog)', change: { local: 'watchdog' } }, { label: 'without asking peers (timer)', change: { local: 'timer' } },
      { label: 'without any local undo', change: { local: 'none' } }, { label: 'without capacity forecast', change: { headroom: false } }, { label: 'without mixture check', change: { mixture: false } },
      { label: 'without cell check', change: { cellGate: false } }, { label: 'random shares instead of cells', change: { order: 'percent' } },
    ];
    const jobs = parts.flatMap((p) => keys.flatMap((scenario) => SEEDS.slice(0, 5).map((seed) => { const t = tuned('full'); return { policy: 'full', scenario, seed, ...t, change: { ...t.change, ...p.change } }; })));
    const r = await rows(jobs, 5);
    save('ablation', { seeds: SEEDS.slice(0, 5), rows: r.map((x, i) => ({ part: parts[Math.floor(i / keys.length)]!.label, ...x })) });
    for (const p of parts) console.log(p.label.padEnd(36), r.slice(parts.indexOf(p) * keys.length, (parts.indexOf(p) + 1) * keys.length).reduce((a, x) => a + x.outage, 0).toFixed(1));
  },
  /** Per-setting fallbacks, with the worst rollout policy and the full one. */
  async fallback() {
    const cases = ['crash', 'empty', 'cut', 'cut-control', 'leak', 'overload', 'expiry'];
    const jobs = ['push', 'full'].flatMap((p) => [false, true].flatMap((fallback) => cases.flatMap((scenario) => SEEDS.slice(0, 5).map((seed) => { const t = tuned(p); return { policy: p, scenario, seed, ...t, change: { ...t.change, fallback } }; }))));
    const r = await rows(jobs, 5);
    save('fallback', { seeds: SEEDS.slice(0, 5), rows: r.map((x, i) => ({ fallback: Math.floor(i / cases.length) % 2 === 1, ...x })) });
    print(r);
  },
  async scale() {
    const sizes = [[5, 8], [10, 20], [25, 40], [50, 40]] as const;
    const jobs = sizes.flatMap(([cells, perCell]) => ['good', 'cut', 'expiry', 'fix'].flatMap((scenario) => ['cells-watchdog', 'full'].flatMap((p) => SEEDS.slice(0, 2).map((seed) => ({ policy: p, scenario, seed, ...tuned(p), options: { cells, perCell } })))));
    const r = await rows(jobs, 2);
    save('scale', { seeds: SEEDS.slice(0, 2), rows: r.map((x, i) => ({ nodes: sizes[Math.floor(i / 8)]![0] * sizes[Math.floor(i / 8)]![1], ...x })) });
    print(r);
  },
  async chaos() {
    const n = Number(process.argv[3] ?? 1500), threads = 6;
    const all = (await Promise.all(Array.from({ length: threads }, (_, k) => new Promise<ChaosResult[]>((ok, no) => {
      new Worker(new URL(import.meta.url), { workerData: { chaos: true, from: 10_001 + k, step: threads, to: 10_000 + n } }).on('message', ok).on('error', no);
    })))).flat();
    const sum = (f: (r: ChaosResult) => number) => all.reduce((a, r) => a + f(r), 0);
    const broken = all.filter((r) => r.broken.length > 0);
    save('chaos', { histories: all.length, firstSeed: 10_001, changes: sum((r) => r.submitted), restarts: sum((r) => r.restarts), localUndos: sum((r) => r.localUndos), broken });
    console.log(all.length, 'histories,', broken.length, 'broken', broken.slice(0, 5));
  },
};
function print(r: Row[]): void {
  for (const x of r) console.log(x.scenario.padEnd(16), x.policy.padEnd(15), x.outage.toFixed(1).padStart(6), `[${x.outageMin.toFixed(1)}-${x.outageMax.toFixed(1)}]`, 'cells', x.worstCells.toFixed(2), 'reach', x.reached.toFixed(2),
    'restore', x.restore, `never ${x.neverRestored}`, 'delivered', x.delivered, `(${x.deliveredRuns})`, 'undos', x.localUndos.toFixed(0), 'lost', x.controlLost.toFixed(0), 'stranded', x.stranded.toFixed(2), 'split', x.split, JSON.stringify(x.finals));
}
if (!isMainThread && workerData?.chaos) {
  const out: ChaosResult[] = [];
  for (let s = workerData.from; s <= workerData.to; s += workerData.step) out.push(chaos(s));
  parentPort!.postMessage(out);
} else if (isMainThread && process.argv[1]?.endsWith('sims.ts')) {
  const go = what[process.argv[2] ?? ''];
  if (!go) { console.error(`usage: node experiments/sims.ts <${Object.keys(what).join('|')}>`); process.exit(2); }
  await go();
}

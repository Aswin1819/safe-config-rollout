// A short tour: what each policy does with a harmful change, a time bomb, and an urgent fix. About 20 seconds.
import { policy } from '../src/policy.ts';
import { scenario } from '../src/scenarios.ts';
import type { Outcome } from '../src/sim.ts';
import { runAll, type Job } from './pool.ts';
import { tuned } from './sims.ts';

const show = [
  { key: 'cut', say: 'A change that cuts nodes off from users and from the control plane' },
  { key: 'expiry', say: 'A certificate that works everywhere, then expires everywhere, 4 minutes after release' },
  { key: 'fix', say: 'A good, urgent fix during an attack; the control plane then stops for 4 minutes' },
];
const policies = ['push', 'canary-auto', 'cells-timer', 'cells-watchdog', 'full'];
const jobs: Job[] = show.flatMap((s) => policies.map((p) => ({ policy: p, scenario: s.key, seed: 1, ...tuned(p), options: { timeline: true } })));
const out = await runAll(jobs, 4);
const shades = ' .:-=+*#%@';
const draw = (o: Outcome): string => Array.from({ length: 70 }, (_, i) => {
  const part = o.timeline!.slice(i * 10, i * 10 + 10);
  return shades[Math.round(part.reduce((a, x) => a + x.ok, 0) / part.length * 9)];
}).join('');
console.log('200 simulated nodes running the real agent and control plane code. Each character is 10 s; @ = all users served, blank = nobody.\n');
for (const s of show) {
  console.log(s.say + (scenario(s.key).group === 'good' ? '   (undoing it is the mistake)' : ''));
  for (const p of policies) {
    const o = out[jobs.findIndex((j) => j.policy === p && j.scenario === s.key)]!;
    console.log(`  ${policy(p).name.padEnd(38)} |${draw(o)}| ${o.outageSeconds.toFixed(0).padStart(4)} s of outage, ${o.localUndos} nodes went back alone`);
  }
  console.log('');
}

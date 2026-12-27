// Breaks the code on purpose, one promise at a time, and checks that the quick tests notice.
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const M = [
  ['I1 accept unsigned configuration', 'agent.ts', "|| !this.o.keys.author.verify(bundleBody(b), b.sig) ", ''],
  ['I1 accept unsigned directives', 'agent.ts', 'if (whole !== this.last && !this.o.keys.control.verify(directiveBody(d), d.sig)) return false;', ''],
  ['I1 trust a signature seen before, whatever it covers', 'agent.ts', 'const whole = directiveBody(d) + d.sig;', 'const whole = d.sig;'],
  ['I1 let a message replace a stored version', 'agent.ts', 'const fresh = have ? null : b;', 'const fresh = b;'],
  ['I5 forget what was sent', 'controller.ts', 'own.push(sent.version);', ''],
  ['I7 go back to a version that was never accepted', 'agent.ts', "const safe = phase === 'trial' ? previous : version;", 'const safe = version;'],
  ['I2 undo accepted changes on silence', 'evidence.ts', "if (s.phase === 'trial' && s.silentFor >= t.lease) return undo('lease');", "if (s.silentFor >= t.lease) return undo('lease');"],
  ['I2 undo although the control plane is there', 'evidence.ts', 'if (!sick || !silent) return STAY;', 'if (!sick) return STAY;'],
  ['I3 hold a trial for ever', 'evidence.ts', "if (s.silentFor >= t.holdCap && ", "if (false && "],
  ['I3 a restart extends the trial', 'agent.ts', '      this.lastHeard = Math.min(now, disk.heardAt);\n', ''],
  ['I4 accept old directives', 'agent.ts', '|| d.seq < this.disk.seq) return false;', ') return false;'],
  ['I4 reuse numbers after a restart', 'controller.ts', 'this.seq = disk.seqCeiling;', 'this.seq = 1;'],
  ['I5 count on the best version, not the worst', 'fleet.ts', 'n.settings.every(', 'n.settings.some('],
  ['I5 skip the undo mix', 'controller.ts', "if (mix.length > 0) {", 'if (false) {'],
  ['I6 forget to store the decision', 'controller.ts', "    this.save({ ...(status === 'undone' ? { accepted: r.base } : {}), rollout: { ...r, status, why, endedAt: now } });", "    this.disk = { ...this.disk, ...(status === 'undone' ? { accepted: r.base } : {}), rollout: { ...r, status, why, endedAt: now } };"],
  ['I7 apply before saving', 'agent.ts', '    this.save({ ...to, boots: 0,', '    if (b) this.env.apply(b.settings, b.version);\n    this.save({ ...to, boots: 0,'],
  ['I7 drop the old version', 'agent.ts', 'x.version === to.version || x.version === to.previous', 'x.version === to.version'],
  ['I6 believe a decision that could not be stored', 'controller.ts', '    this.env.save(next);\n    this.disk = next;', '    this.disk = next;\n    this.env.save(next);'],
  ['I7 believe a change that could not be stored', 'agent.ts', '    this.env.save(next);\n    this.disk = next;', '    this.disk = next;\n    this.env.save(next);'],
  ['I5 count on dead nodes', 'controller.ts', '...unsafe(mixed, true)', ''],
  ['A wave passes although nobody in it serves users', 'controller.ts', ' && (newest.length === 0 || newest.some(shows))', ''],
  ['I8 never repair a drifted node', 'controller.ts', 'if (!d || drifted ||', 'if (!d ||'],
  ['A wave passes on silence', 'controller.ts', 'if (!this.proven(r, now)) {', 'if (false) {'],
  ['Old answers count as evidence', 'evidence.ts', 'filter((p) => p.age <= symptom)', 'filter(() => true)'],
  ['An idle node counts as proof', 'evidence.ts', "l.filter((p) => p.health !== 'idle')", 'l'],
];
const root = '.data/mutants';
rmSync(root, { recursive: true, force: true });
const only = process.argv[2];
// The failure tests that need no real processes take part too.
const todo = M.map((m, i) => [i, ...m]).filter((m) => !only || m[1].includes(only));
const lines = [];
async function one([i, name, file, from, to]) {
  const dir = `${root}/${i}`;
  mkdirSync(dir, { recursive: true });
  for (const d of ['src', 'tests/unit', 'tests/failure', 'package.json']) cpSync(d, `${dir}/${d}`, { recursive: true });
  const text = readFileSync(`${dir}/src/${file}`, 'utf8');
  if (text.split(from).length !== 2) throw new Error(`mutation "${name}" does not match once`);
  writeFileSync(`${dir}/src/${file}`, text.replace(from, () => to));
  const out = await new Promise((ok) => {
    let s = '';
    const p = spawn(process.execPath, ['--test', '--test-reporter=tap', 'tests/unit/*.test.ts', 'tests/failure/*.test.ts'], { cwd: dir });
    p.stdout.on('data', (d) => { s += d; }); p.on('exit', (code) => ok({ code, s }));
  });
  const failed = [...out.s.matchAll(/^not ok \d+ - (.*?)(?<!# TODO.*)$/gm)].map((m) => m[1]).filter((n) => !n.endsWith('.test.ts'));
  lines[i] = `${failed.length > 0 ? 'caught ' : 'MISSED '} ${name}${failed.length ? `  <- ${failed[0]}` : ''}`;
  console.log(lines[i]);
}
await Promise.all([0, 1, 2, 3].map(async () => { for (let m; (m = todo.shift());) await one(m); }));
const all = lines.filter(Boolean), caught = all.filter((l) => l.startsWith('caught')).length;
if (!only) writeFileSync('results/mutation.txt', `${all.join('\n')}\n\n${caught} of ${all.length} caught\n`);
console.log(`${caught} of ${all.length} caught`);
rmSync(root, { recursive: true, force: true });
process.exit(caught === all.length ? 0 : 1);

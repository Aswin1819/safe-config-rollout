// Builds results/report.html (one page, no network) and the README chart from the files in results/.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { POLICIES } from '../src/policy.ts';
import { SCENARIOS } from '../src/scenarios.ts';
import { runAll, type Job } from './pool.ts';
import { tuned, type Row } from './sims.ts';

const load = (n: string): any => existsSync(`results/${n}.json`) ? JSON.parse(readFileSync(`results/${n}.json`, 'utf8')) : null;
const compare = load('compare') as { rows: Row[]; withheld: Row[]; machine: any; date: string };
const silence = load('silence').rows as (Row & { rule: string; outageLength: number | null })[];
const speed = load('speed').rows as (Row & { bakeSeconds: number })[];
const ablation = load('ablation').rows as (Row & { part: string })[];
const fallback = load('fallback').rows as (Row & { fallback: boolean })[];
const scale = load('scale').rows as (Row & { nodes: number })[];
const chaos = load('chaos'), real = load('real'), heldout = load('heldout'), tunedFile = load('tuned');

const n1 = (x: number): string => x === 0 ? '0' : x < 0.05 ? '<0.1' : x < 9.95 ? x.toFixed(1) : String(Math.round(x));
const esc = (s: unknown): string => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const short: Record<string, string> = { push: 'Push to all', 'canary-manual': 'Canary, manual', 'canary-auto': 'Canary, auto', 'canary-timer': 'Canary, auto, timer', 'cells-timer': 'Cells, timer', 'cells-watchdog': 'Cells, watchdog', full: 'This design' };
const table = (head: string[], body: (string | number)[][], left = 1): string =>
  `<div class="scroll"><table><thead><tr>${head.map((h, i) => `<th${i < left ? ' class="l"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c, i) => String(c).startsWith('<td') ? c : `<td${i < left ? ' class="l"' : ''}>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;

interface Line { name: string; slot: number; points: [number, number][]; dash?: boolean }
/** A line chart with a crosshair. Axis labels carry the units. */
function lines(o: { title: string; x: string; y: string; lines: Line[]; w?: number; h?: number; yMax?: number; ticks?: number[]; log?: boolean }): string {
  const W = o.w ?? 680, H = o.h ?? 300, L = 52, R = 150, T = 14, B = 42;
  const xs = o.lines.flatMap((l) => l.points.map((p) => p[0])), x0 = Math.min(...xs), x1 = Math.max(...xs);
  const y1 = o.yMax ?? Math.max(1, ...o.lines.flatMap((l) => l.points.map((p) => p[1]))) * 1.05;
  const fx = (x: number) => o.log ? Math.log(x) : x;
  const X = (x: number) => L + (fx(x) - fx(x0)) / (fx(x1) - fx(x0)) * (W - L - R), Y = (y: number) => T + (1 - y / y1) * (H - T - B);
  const step = [0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200].find((s) => y1 / s <= 5) ?? 500;
  const grid = Array.from({ length: Math.floor(y1 / step + 1e-9) + 1 }, (_, i) => i * step);
  const ends = o.lines.map((l) => ({ l, y: Y(l.points.at(-1)![1]) })).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) ends[i]!.y = Math.max(ends[i]!.y, ends[i - 1]!.y + 15);
  const over = Math.max(0, (ends.at(-1)?.y ?? 0) - (H - B)); for (const e of ends) e.y -= over;
  const data = esc(JSON.stringify({ L, x0: fx(x0), x1: fx(x1), w: W - L - R, log: !!o.log, W, lines: o.lines.map((l) => ({ n: l.name, p: l.points })) }));
  return `<figure class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.title)}" data-c="${data}">
${grid.map((g) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(g)}" y2="${Y(g)}"/><text class="t" x="${L - 8}" y="${Y(g) + 4}" text-anchor="end">${Math.round(g * 100) / 100}</text>`).join('')}
${(o.ticks ?? [...new Set(xs)]).map((x) => `<text class="t" x="${X(x)}" y="${H - B + 17}" text-anchor="middle">${x}</text>`).join('')}
<text class="t" x="${(L + W - R) / 2}" y="${H - 6}" text-anchor="middle">${esc(o.x)}</text>
${o.lines.map((l) => `<polyline class="s${l.slot}" fill="none" stroke-width="2" ${l.dash ? 'stroke-dasharray="5 4"' : ''} points="${l.points.map((p) => `${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(' ')}"/>`).join('')}
${ends.map((e) => `<line class="s${e.l.slot}" stroke-width="2" ${e.l.dash ? 'stroke-dasharray="3 2"' : ''} x1="${W - R + 6}" x2="${W - R + 18}" y1="${e.y}" y2="${e.y}"/><text class="n" x="${W - R + 22}" y="${e.y + 4}">${esc(e.l.name)}</text>`).join('')}
<line class="cross" y1="${T}" y2="${H - B}" x1="-9" x2="-9"/></svg><figcaption>${esc(o.y)}</figcaption></figure>`;
}

const cell = (p: string, s: string): Row => compare.rows.find((r) => r.policy === p && r.scenario === s)!;
const heat = (v: number): string => { const k = v < 0.05 ? 0 : v < 1 ? 1 : v < 10 ? 2 : v < 50 ? 3 : v < 200 ? 4 : 5; return `<td class="h${k}">${n1(v)}</td>`; };
const mainTable = (group: string): string => table(['Situation', ...POLICIES.map((p) => short[p.key]!), ...(group === 'good' ? ['Outside fault alone'] : [])],
  [...SCENARIOS.filter((s) => s.group === group).map((s) => [s.name, ...POLICIES.map((p) => heat(cell(p.key, s.key).outage)), ...(group === 'good' ? [n1(compare.withheld.find((r) => r.scenario === s.key)!.outage)] : [])]),
    ['Sum', ...POLICIES.map((p) => `<td><b>${n1(SCENARIOS.filter((s) => s.group === group).reduce((a, s) => a + cell(p.key, s.key).outage, 0))}</b></td>`), ...(group === 'good' ? [''] : [])]]);

const bySilence = (rule: string, scenario: string, slot: number, dash = false): Line => ({
  name: rule, slot, dash, points: silence.filter((r) => r.rule === rule && r.scenario === scenario && r.outageLength !== null).map((r) => [r.outageLength!, r.outage]),
});
const shown = ['timer 30 s', 'timer 120 s', 'timer 300 s', 'this design'];
const fixChart = lines({ title: 'Outage seconds after an urgent fix, by length of the control plane outage', x: 'control plane outage, seconds', y: 'Outage seconds (failed user requests, as seconds of a full outage). Mean of 10 runs. The attack goes on throughout; nodes that undo the fix are hurt by it again.', lines: shown.map((r, i) => bySilence(r, 'fix', i + 1)) });
const rules = [...new Set(silence.map((r) => r.rule))];
const at = (rule: string, scenario: string, len: number | null = null): Row => silence.find((r) => r.rule === rule && r.scenario === scenario && r.outageLength === len)!;
const silenceTable = table(['Rule on each node', 'Fix, control down 2 min', 'Fix, control down 4 min', 'Fix accepted, then double outage', 'Path to users and control cut', 'Certificate expires after acceptance', 'Nodes stranded when only control is cut', 'Control plane lost when the change overloads it (s)'],
  rules.map((r) => [r, heat(at(r, 'fix', 120).outage), heat(at(r, 'fix', 240).outage), heat(at(r, 'fix-both').outage), heat(at(r, 'cut').outage), heat(at(r, 'expiry').outage), String(Math.round(at(r, 'cut-control').stranded * 200)), String(Math.round(at(r, 'kills-control').controlLost))]));

const curves = await runAll(['expiry', 'fix', 'fix-both'].flatMap((scenario) => ['cells-timer', 'cells-watchdog', 'full'].map((p): Job => ({ policy: p, scenario, seed: 201, ...tuned(p), options: { timeline: true } }))));
const curve = (i: number, title: string): string => `<h4>${title}</h4>` + lines({
  title, x: 'seconds after release', y: 'Share of user requests answered (%). One run, seed 201.', h: 220, yMax: 100, ticks: [0, 120, 240, 360, 480, 600, 700],
  lines: curves.slice(i * 3, i * 3 + 3).map((o, k) => ({ name: short[o.policy]!, slot: k + 1, points: o.timeline!.filter((_, j, a) => j % 4 === 0 || j === a.length - 1).map((p) => [p.t, Math.round(p.ok * 1000) / 10]) })),
});
const speedChart = lines({ title: 'Delivery time and harm by watching time', x: 'watching time per wave, seconds (log scale)', y: 'Seconds until all 200 nodes run a good change, this design. The harm that a longer watch prevents is in the table below.', log: true,
  lines: [{ name: 'delivery', slot: 1, points: speed.filter((r) => r.policy === 'full' && r.scenario === 'good' && r.delivered !== null).map((r) => [r.bakeSeconds, r.delivered!]) }] })
  + table(['Watching time per wave (s)', 'Good change everywhere after (s)', 'Slow leak: outage seconds', 'Whole-cell overload: outage seconds', 'Empty value: outage seconds'], [...new Set(speed.map((r) => r.bakeSeconds))].map((b) => { const f = (s: string) => speed.find((r) => r.policy === 'full' && r.scenario === s && r.bakeSeconds === b)!; return [Math.round(b), f('good').delivered ?? 'never', n1(f('leak').outage), n1(f('overload').outage), n1(f('empty').outage)]; }));
const parts = [...new Set(ablation.map((r) => r.part))];
const ablationTable = table(['Version', 'Sum over all situations', 'Certificate', 'Urgent fix', 'Fix, double outage', 'Whole-cell overload', 'Earlier work', 'Stranded nodes (all situations)'], parts.map((p) => { const l = ablation.filter((r) => r.part === p), f = (s: string) => heat(l.find((r) => r.scenario === s)!.outage); return [p, `<td><b>${n1(l.reduce((a, r) => a + r.outage, 0))}</b></td>`, f('expiry'), f('fix'), f('fix-both'), f('overload'), f('uplinks'), String(Math.round(l.reduce((a, r) => a + r.stranded, 0) * 200))]; }));
const fallbackTable = table(['Policy', 'Fallbacks', ...[...new Set(fallback.map((r) => r.scenario))].map((s) => SCENARIOS.find((x) => x.key === s)!.name)], ['push', 'full'].flatMap((p) => [false, true].map((f) => [short[p]!, f ? 'on' : 'off', ...fallback.filter((r) => r.policy === p && r.fallback === f).map((r) => heat(r.outage))])), 2);
const scaleTable = table(['Nodes', 'Situation', 'Cells, watchdog', 'This design', 'Delivered after, this design (s)'], [...new Set(scale.map((r) => r.nodes))].flatMap((n) => ['good', 'cut', 'expiry', 'fix'].map((s) => { const f = (p: string) => scale.find((r) => r.nodes === n && r.scenario === s && r.policy === p)!; return [n, SCENARIOS.find((x) => x.key === s)!.name, heat(f('cells-watchdog').outage), heat(f('full').outage), f('full').delivered ?? '']; })), 2);
const deliveryTable = table(['Good change', ...POLICIES.map((p) => short[p.key]!)], SCENARIOS.filter((s) => s.group === 'good').map((s) => [s.name, ...POLICIES.map((p) => { const c = cell(p.key, s.key); return c.deliveredRuns === 0 ? 'never' : `${Math.round(c.delivered!)}${c.deliveredRuns < c.runs ? ` (${c.deliveredRuns}/${c.runs})` : ''}`; })]));
const undoTable = table(['Good change', ...['cells-timer', 'cells-watchdog', 'full'].map((p) => short[p]!)], SCENARIOS.filter((s) => s.group === 'good').map((s) => [s.name, ...['cells-timer', 'cells-watchdog', 'full'].map((p) => Math.round(cell(p, s.key).localUndos))]));
type Held = Row & { name: string; group: string; prediction: string };
const heldPolicies = ['canary-auto', 'canary-timer', 'cells-timer', 'cells-watchdog', 'full'];
const heldRows = heldout.rows as Held[], heldKeys = [...new Set(heldRows.map((r) => r.scenario))];
const heldTable = table(['Situation', '', ...heldPolicies.map((p) => short[p]!), 'Delivered, this design', 'Predicted best'], heldKeys.map((k) => { const f = (p: string) => heldRows.find((r) => r.scenario === k && r.policy === p)!; const d = f('full'); return [d.name, d.group, ...heldPolicies.map((p) => heat(f(p).outage)), d.group === 'good' ? `${d.deliveredRuns}/${d.runs}` : '', short[d.prediction] ?? d.prediction]; }), 2);
interface RealRun { outageSeconds: number; localUndos: number; final: string; deliveredSeconds: number | null }
interface RealCell { policy: string; scenario: string; real: RealRun[]; simulated: RealRun[]; rejected: { reasons: string[] }[] }
const span = (l: number[]): string => { const a = n1(Math.min(...l)), b = n1(Math.max(...l)); return l.length === 0 ? '-' : a === b ? a : `${a} to ${b}`; };
const ends = (l: RealRun[]): string => [...new Set(l.map((r) => r.final))].join(', ');
const realPart = real === null ? '' : `<h2>Real processes against the simulator</h2><p>40 nodes in 5 cells, in 2 host processes plus a control plane process, with real HTTP, Ed25519 signatures and files. Time runs ten times faster than in the simulator: one simulated second is 100 ms. ${real.runs.counted} runs counted, ${real.runs.rejected} rejected because a process stalled or died, and repeated with the same seed. Ranges are over runs. Both columns use the same fleet size.</p>`
  + table(['Situation', 'Policy', 'Outage s, real', 'Outage s, simulated', 'Went back alone, real', 'Simulated', 'End, real', 'End, simulated', 'Runs', 'Rejected'], (real.cells as RealCell[]).map((c) => [SCENARIOS.find((s) => s.key === c.scenario)!.name, short[c.policy]!, span(c.real.map((r) => r.outageSeconds)), span(c.simulated.map((r) => r.outageSeconds)), span(c.real.map((r) => r.localUndos)), span(c.simulated.map((r) => r.localUndos)), ends(c.real), ends(c.simulated), c.real.length, c.rejected.length]), 2);

const palette = [['#257de0', '#338ced'], ['#f47230', '#e76624'], ['#00b894', '#00a888'], ['#f2a600', '#d28e05']];
const css = `:root{color-scheme:light;--bg:#fff;--ink:#191919;--soft:#666;--line:#e6e6e6;${palette.map((p, i) => `--s${i + 1}:${p[0]}`).join(';')};--h0:#fff;--h1:#eaf3fe;--h2:#cce3fd;--h3:#9dc8f7;--h4:#519ced;--h5:#1757ac;--hi4:#111;--hi5:#fff}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#191919;--ink:#efefef;--soft:#9c9c9c;--line:#333;${palette.map((p, i) => `--s${i + 1}:${p[1]}`).join(';')};--h0:#191919;--h1:#16283f;--h2:#123560;--h3:#0f4a96;--h4:#2370cd;--h5:#9dc8f7;--hi4:#fff;--hi5:#111}}
body{background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif;max-width:1080px;margin:0 auto;padding:24px 20px 80px}h1{font-size:1.7rem;line-height:1.25}h2{margin-top:2.4em;font-size:1.25rem}h4{margin:1.4em 0 0}p{max-width:74ch}
.scroll{overflow-x:auto}table{border-collapse:collapse;font-size:14px;margin:12px 0}th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:right;font-variant-numeric:tabular-nums}th{color:var(--soft);font-weight:500;vertical-align:bottom;max-width:9.5em}.l{text-align:left}td.l{min-width:13em}
${[0, 1, 2, 3, 4, 5].map((i) => `.h${i}{background:var(--h${i})${i > 3 ? `;color:var(--hi${i})` : ''}}`).join('')}
.chart{margin:12px 0;max-width:760px}.chart svg{width:100%;display:block}figcaption,.note{color:var(--soft);font-size:14px;max-width:74ch}.grid{stroke:var(--line)}.t{fill:var(--soft);font-size:12px}.n{fill:var(--ink);font-size:12px}.cross{stroke:var(--soft);stroke-width:1}
${palette.map((_, i) => `.s${i + 1}{stroke:var(--s${i + 1})}`).join('')}#tip{position:fixed;pointer-events:none;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font-size:13px;display:none;box-shadow:0 2px 8px #0003}`;
const js = `const tip=document.getElementById('tip');for(const s of document.querySelectorAll('svg[data-c]')){const c=JSON.parse(s.dataset.c),x=s.querySelector('.cross');s.addEventListener('pointermove',e=>{const r=s.getBoundingClientRect(),u=(e.clientX-r.left)/r.width*c.W;let v=c.x0+(u-c.L)/c.w*(c.x1-c.x0);if(u<c.L||u>c.L+c.w+4){tip.style.display='none';x.setAttribute('x1',-9);x.setAttribute('x2',-9);return}const f=p=>c.log?Math.log(p[0]):p[0];const near=l=>l.p.reduce((a,p)=>Math.abs(f(p)-v)<Math.abs(f(a)-v)?p:a);const at=near(c.lines[0]);const px=c.L+(f(at)-c.x0)/(c.x1-c.x0)*c.w;x.setAttribute('x1',px);x.setAttribute('x2',px);tip.textContent='';const b=document.createElement('b');b.textContent=at[0]+' s';tip.append(b);for(const l of c.lines){const d=document.createElement('div');d.textContent=l.n+': '+Math.round(near(l)[1]*10)/10;tip.append(d)}tip.style.display='block';tip.style.left=Math.min(e.clientX+14,innerWidth-190)+'px';tip.style.top=e.clientY+14+'px'});s.addEventListener('pointerleave',()=>{tip.style.display='none'})}`;

const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Safe configuration rollout: results</title><style>${css}</style></head><body>
<h1>Safe configuration rollout: results</h1>
<p>Simulated fleet of 200 nodes in 10 cells running the real agent and control plane code, on ${esc(compare.date)}, Node ${esc(compare.machine.node)}. ${compare.rows[0]!.runs} runs per cell of each table unless stated.</p>
<p><b>Outage seconds</b> is every failed user request in the whole fleet, from release until 700 s later, divided by the normal request rate. 10 means as much harm as the whole fleet being down for 10 s. The person who undoes a change by hand is assumed to need 5 minutes. Stronger colour means more harm.</p>
<h2>Harmful changes</h2>${mainTable('harmful')}<p class="note">The sums count failed user requests only. When changed nodes overload the control plane, users notice nothing, so that row is near zero for everybody. How long the control plane stayed lost is in the table of rules below.</p>
<h2>Good changes, with and without outside faults</h2><p>Undoing these is the mistake. The last column shows what the outside fault costs when no change is released at all; during an attack a fix that arrives does better than that.</p>${mainTable('good')}
<h4>Seconds until every node runs the good change</h4>${deliveryTable}<h4>Nodes that went back alone from a good change (mean, of 200; a node can do so twice)</h4>${undoTable}
<h2>Held-out situations</h2><p>Written by a separate reviewer who had not designed the rules, with predictions noted first; several were chosen because this design was expected to lose. Bugs they exposed were fixed; the rules were not changed to do better here. Seeds 301 to 310.</p>${heldTable}
<h2>When the control plane goes silent: which rule?</h2>${fixChart}${silenceTable}
<p class="note">Timer rules use cell waves and a cell check. A longer timer keeps a good fix for longer but leaves cut-off nodes broken for longer.</p>
<h2>Three situations, second by second</h2>${curve(0, 'Certificate expires everywhere, 4 minutes after release')}${curve(1, 'Urgent fix, then the control plane stops for 4 minutes')}${curve(2, 'Fix accepted, then the control plane stops and an unrelated dependency fails')}
<h2>Which part earns its place?</h2><p>This design with one part removed. 5 runs per situation.</p>${ablationTable}
<h2>Speed against containment</h2>${speedChart}
<h2>Fallback values per setting</h2><p>Off everywhere above. Nodes replace a value they know they cannot use and say so. It helps with known mistakes even when a change is pushed to everybody, and does nothing for the others.</p>${fallbackTable}
<h2>Fleet size</h2><p>2 runs each.</p>${scaleTable}
${realPart}
<h2>Random histories</h2><p>${chaos.histories} random histories with ${chaos.changes} changes, ${chaos.restarts} process restarts and ${chaos.localUndos} local undos. Histories that broke a promise: ${chaos.broken.length}.</p>
<h2>Tuning</h2><p>Chosen on seeds ${tunedFile.seeds.join(', ')}: ${esc(JSON.stringify(tunedFile.chosen))}. The same five timer values (15 to 300 s) and two confirmation moments for each rule; this design also had three values for the length of taking turns. A first version of this grid stopped at 60 s, which held the simple rules back; it was widened before the published runs.</p>
<div id="tip"></div><script>${js}</script></body></html>`;
writeFileSync('results/report.html', html);

// The README picture: the same chart as plain SVG with its own colours, readable on light and dark pages.
const svg = fixChart.match(/<svg[\s\S]*<\/svg>/)![0].replace(/ data-c="[^"]*"/, ' xmlns="http://www.w3.org/2000/svg"').replace(/<line class="cross"[^>]*>/, '')
  .replace('role="img"', 'role="img" font-family="system-ui,sans-serif"').replace(/>/, `><style>.grid{stroke:#e6e6e6}.t{fill:#666;font-size:12px}.n{fill:#191919;font-size:12px}${palette.map((p, i) => `.s${i + 1}{stroke:${p[0]}}`).join('')}</style><rect width="100%" height="100%" fill="#fff"/>`);
writeFileSync('results/silence.svg', svg);
console.log('results/report.html written');

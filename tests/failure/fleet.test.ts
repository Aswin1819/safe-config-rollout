// Targeted schedules against the whole fleet: the control plane dies at every save, changes overlap, nodes return late.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASE, type Settings } from '../../src/config.ts';
import { signBundle, type Controller, type Lane } from '../../src/controller.ts';
import { policy, type Policy } from '../../src/policy.ts';
import { scenario } from '../../src/scenarios.ts';
import { Fleet, type SimNode, type SimOptions } from '../../src/sim.ts';
import { TIMING } from '../../src/timing.ts';

const FAST = { ...TIMING, bake: 10_000 };
const full = policy('full');
const fleet = (o: Partial<SimOptions> = {}): Fleet => new Fleet({ policy: full, scenario: scenario('good'), seed: 1, cells: 3, perCell: 4, loss: 0, timing: FAST, ...o });
const go = (f: Fleet, from: number, to: number, each?: (s: number) => void): void => { for (let s = from; s <= to; s++) { each?.(s); f.step(s * 1000, true); } };
const submit = (f: Fleet, version: number, c: Partial<Settings>, s: number, lane: Lane = 'normal') => f.controller!.submit(signBundle(version, { ...BASE, ...c }, f.key), lane, s * 1000);
const versions = (f: Fleet): number[] => [...new Set(f.nodes.map((n) => n.disk.version))];
/** Only these nodes lose the control plane; nodes of cut cells keep doing so as before. */
function cutNodes(f: Fleet, who: (n: SimNode) => boolean): void {
  for (const n of f.nodes) { const reach = n.app.reach.bind(n.app); n.app.reach = (d, now) => !(d === 'control' && who(n)) && reach(d, now); }
}

class Died extends Error {}
/** One rollout in which the control plane dies at its k-th save and starts again three seconds later. */
function dieAt(k: number, stored: boolean, change: Partial<Settings>, p: Policy) {
  const f = fleet({ policy: p });
  let saves = 0, dead = -1, resumed = false;
  const stopped = new Set<number>();
  const guard = (c: Controller): Controller => {
    const env = (c as unknown as { env: { save(d: Fleet['controlDisk']): void } }).env, save = env.save;
    env.save = (d) => {
      saves++;
      if (saves === k && !stored) throw new Died();
      save(d);
      if (saves === k) throw new Died();
    };
    return c;
  };
  for (let s = 1; s <= 260; s++) {
    if (!f.controller && s >= dead + 3) f.controller = guard(f.startController(s * 1000));
    try {
      if (s === 5) guard(f.controller!);
      if (s >= 5 && f.controller && f.controlDisk.rollout === null) submit(f, 2, change, s);
      f.step(s * 1000, true);
    } catch (e) { if (!(e instanceof Died)) throw e; f.controller = null; dead = s; }
    const r = f.controlDisk.rollout;
    if (r && (r.status === 'undone' || r.status === 'refused')) stopped.add(r.attempt);
    if (r?.status === 'running' && stopped.has(r.attempt)) resumed = true;
  }
  return { f, saves, resumed };
}
test('I4, I6, I8: the control plane may die at any save, before or after it is stored', () => {
  for (const [change, end] of [[{ rules: 80 }, 'done'], [{ blockPrefix: '' }, 'undone'], [{ egress: [] }, 'undone']] as const) {
    const total = dieAt(0, true, change as Partial<Settings>, full).saves;
    assert.ok(total > 10);
    for (let k = 1; k <= total; k++) for (const stored of [true, false]) {
      const { f, resumed } = dieAt(k, stored, change as Partial<Settings>, full);
      const what = `${JSON.stringify(change)} save ${k} ${stored ? 'stored' : 'lost'}`;
      assert.equal(resumed, false, `${what}: resumed`);
      assert.equal(f.controlDisk.rollout?.status, end, what);
      assert.deepEqual(versions(f), [f.controlDisk.accepted], what);
    }
  }
});

test('I8: outages longer than the hold limit, more often than the retry limit, still end in one version', () => {
  const f = fleet({ timing: { ...FAST, lease: 10_000, holdCap: 30_000, turns: 10_000 } });
  let down = false, left = 6, since = 0;
  go(f, 1, 900, (s) => {
    if (s === 10) submit(f, 2, { rules: 80 }, s);
    // Stops each time some node is on trial, and stays away until every trial has ended.
    if (!down && left > 0 && f.nodes.some((n) => n.disk.phase === 'trial') && s - since > 12) { f.controller = null; down = true; left--; since = s; }
    else if (down && s - since > 50) { f.controller = f.startController(s * 1000); down = false; since = s; }
  });
  assert.equal(left < 6, true);
  assert.ok(['done', 'undone'].includes(f.controlDisk.rollout!.status), f.controlDisk.rollout!.status);
  assert.deepEqual(versions(f), [f.controlDisk.accepted]);
});

test('I8: nodes away for several versions come back to the accepted one', () => {
  const f = fleet({ cells: 5, perCell: 5, timing: { ...FAST, probation: 60_000 } });
  let away = false;
  // One node of 25: below the 5% that count as widespread trouble.
  cutNodes(f, (n) => away && n.info.node === 'c1n1');
  let v = 1;
  go(f, 1, 700, (s) => {
    if (s === 5) away = true;
    if (s === 500) away = false;
    if ([10, 120, 240, 360].includes(s)) submit(f, ++v, { rules: 60 + v }, s);
  });
  assert.equal(f.controlDisk.accepted, v);
  assert.deepEqual(versions(f), [v]);
});

test('I8: an emergency change on top of an unfinished one ends in one version, for every policy', () => {
  for (const key of ['canary-timer', 'cells-watchdog', 'full']) for (const at of [11, 13, 20, 26, 34]) for (const first of [{ rules: 80 }, { blockPrefix: '' }, { egress: ['origin', 'peers'] }]) {
    const f = fleet({ policy: policy(key), timing: TIMING });
    go(f, 1, 420, (s) => { if (s === 10) submit(f, 2, first, s); if (s === at) submit(f, 3, { rules: 70 }, s, 'emergency'); });
    assert.deepEqual([key, at, versions(f), f.controlDisk.accepted], [key, at, [3], 3]);
  }
});

test('I5: a node that took a change but never said so is counted by the capacity check', () => {
  // Uplink b nodes of the first cell receive "drain b" and lose the control plane in that same second. The change is
  // undone, and an emergency "drain a" follows. Their last report says "on version 1", which is no longer true.
  const f = fleet({ cells: 1, perCell: 8, timing: TIMING });
  let cut = false, worst = 1;
  cutNodes(f, (n) => cut && n.info.uplink === 'b');
  go(f, 1, 100, (s) => {
    if (s === 10) submit(f, 2, { drain: ['b'] }, s, 'emergency');
    // The change has been handed out in second 10.
    if (s === 11) cut = true;
    if (f.controlDisk.rollout?.status === 'undone' && f.controlDisk.bundles.every((b) => b.version < 3)) submit(f, 3, { drain: ['a'] }, s, 'emergency');
    if (f.controlDisk.rollout?.version === 3) worst = Math.min(worst, ...f.cellRatio.values());
  });
  assert.ok(f.controlDisk.rollout?.version === 3, 'the second change was offered');
  assert.ok(worst > 0.9, `a cell served ${Math.round(worst * 100)}% of its users`);
});

test('R3: a cell that was dark before the release does not get a good change undone', () => {
  const f = fleet({ cells: 10, perCell: 10, timing: TIMING });
  go(f, 1, 500, (s) => { if (s === 10) f.cutCells.add('c1'); if (s === 25) submit(f, 2, { rules: 80 }, s); });
  assert.equal(f.controlDisk.rollout!.status, 'done', f.controlDisk.rollout!.why);
});
test('R3: one node of 200 dying in the second wave does not stop the rollout for ever without telling anybody', () => {
  const f = fleet({ cells: 10, perCell: 20, timing: TIMING });
  let dead: SimNode | undefined;
  cutNodes(f, (n) => n === dead);
  go(f, 1, 1200, (s) => { if (s === 10) submit(f, 2, { rules: 80 }, s); if (s === 45) dead = f.nodes.find((n) => n.disk.phase === 'trial'); });
  const r = f.controlDisk.rollout!;
  assert.notEqual(r.status, 'running', `wave ${r.wave} is still running after 20 minutes`);
});
test('R3: one dark cell and a control plane restart do not block an urgent fix for the other cells', { todo: 'known limit: admit() counts a node it never heard from as no capacity, without a time limit' }, () => {
  const f = fleet();
  go(f, 1, 400, (s) => {
    if (s === 10) f.cutCells.add('c0');
    if (s === 20) f.controller = f.startController(20_000);
    if (s === 40) submit(f, 2, { attackFilter: true }, s, 'emergency');
  });
  assert.equal(f.controlDisk.rollout!.status, 'done', `after six minutes: ${f.controlDisk.rollout!.status}, ${f.controlDisk.rollout!.why}`);
});

test('the capacity forecast still works after a control plane restart during the first wave', () => {
  const run = (restart: boolean): { reached: number; worst: number } => {
    const f = fleet({ cells: 5, perCell: 10, timing: TIMING });
    let reached = 0, worst = 1;
    go(f, 1, 200, (s) => {
      if (s === 10) submit(f, 2, { inspectDepth: 5 }, s);
      if (restart && s === 11) f.controller = f.startController(11_000);
      reached = Math.max(reached, f.nodes.filter((n) => n.disk.version === 2).length);
      if (s > 1) worst = Math.min(worst, ...f.cellRatio.values());
    });
    return { reached, worst };
  };
  assert.ok(run(false).worst > 0.95, 'without a restart no user notices');
  const r = run(true);
  assert.ok(r.worst > 0.95, `${r.reached} nodes got it and a cell served ${Math.round(r.worst * 100)}%`);
});

test('I5: silent nodes are not counted on, and a cell that is short anyway does not block others', () => {
  const run = (change: Partial<Settings>, dark: (n: SimNode) => boolean) => {
    const f = fleet({ cells: 3, perCell: 10, timing: TIMING });
    let away = false;
    cutNodes(f, (n) => away && dark(n));
    go(f, 1, 60, (s) => { if (s === 5) away = true; if (s === 20) submit(f, 2, change, s); });
    return f.controlDisk.rollout!;
  };
  // Eight of ten nodes on uplink a are silent and may be dead. Draining b would then leave nobody they can be replaced by.
  const half = (n: SimNode) => n.info.cell === 'c0' && n.info.uplink === 'a';
  assert.equal(run({ drain: ['b'] }, half).status, 'queued');
  assert.notEqual(run({ rules: 80 }, (n) => n.info.cell === 'c0').status, 'queued', 'a dark cell gets no worse through this change');
});

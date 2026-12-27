// Small real fleets: 2 cells of 4 nodes in 2 host processes, one control plane process, one simulated second = 100 ms.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Disk } from '../../src/agent.ts';
import { BASE, directiveBody, ed25519, type Directive, type Settings } from '../../src/config.ts';
import { signBundle } from '../../src/controller.ts';
import { Journal } from '../../src/journal.ts';
import { policy } from '../../src/policy.ts';
import { call, pool, serve } from '../../src/real/net.ts';
import { RealFleet } from '../../src/real/run.ts';
import { scenario } from '../../src/scenarios.ts';

// A shorter bake than the default keeps the tests quick. Everything else is the normal policy.
const quick = { ...policy('full'), bake: 0.5 };
const GOOD: Settings = { ...BASE, rules: 80 };

async function fleet(t: TestContext): Promise<RealFleet> {
  const f = new RealFleet({ policy: quick, scenario: scenario('good'), seed: 1, cells: 2, perCell: 4, basePort: 4210 });
  t.after(() => f.stop());
  await f.start();
  await when('every node is known', 20, () => f.nodes.size === 8);
  await seconds(5); // let the control plane hear from everybody
  return f;
}
const seconds = (s: number) => new Promise((done) => setTimeout(done, s * 100));
async function when(what: string, limit: number, ok: () => boolean): Promise<void> {
  for (let i = 0; i < limit * 5; i++) { if (ok()) return; await seconds(0.2); }
  assert.fail(`not within ${limit} s: ${what}`);
}
const versions = (f: RealFleet): number[] => [...f.nodes.values()].map((n) => n.version);
const all = (f: RealFleet, v: number): boolean => versions(f).every((x) => x === v);
const diskOf = (f: RealFleet, node: string): Disk => new Journal<Disk>(join(f.dir, `${node}.json`)).load()!;

test('a good change reaches every node and users notice nothing', async (t) => {
  const f = await fleet(t);
  await f.release(GOOD);
  await when('delivered', 90, () => f.state.accepted === 2 && all(f, 2));
  const o = f.outcome();
  assert.equal(o.final, 'done');
  assert.equal(o.localUndos, 0);
  assert.ok(o.failedShare < 0.02, `${o.failedShare} failed`);
});

test('nodes cut off from everything go back by themselves while the control plane is dead', async (t) => {
  const f = await fleet(t);
  await f.release({ ...BASE, egress: [] });
  await when('first node has it', 10, () => versions(f).includes(2));
  await f.control.kill();
  assert.ok(versions(f).includes(2), 'still on the change when the control plane died');
  await when('undone', 40, () => all(f, 1));
  assert.ok(f.undos.size >= 1);
  assert.equal(f.control.up, false);
});

test('a host killed during a trial restarts on version 1 or with a way back, then all nodes agree', async (t) => {
  const f = await fleet(t);
  await f.release(GOOD);
  // The second wave puts the change on nodes of both hosts.
  const inTrial = (h: number) => f.nodesOf(h).some((n) => f.nodes.get(n)?.phase === 'trial');
  await when('host 1 has a trial', 60, () => inTrial(1));
  await f.hosts[1]!.kill();
  const saved = f.nodesOf(1).map((n) => diskOf(f, n));
  assert.ok(saved.some((d) => d.version === 2 && d.phase === 'trial'));
  for (const d of saved) {
    if (d.version === 1) continue;
    assert.equal(d.version, 2);
    assert.notEqual(d.phase, 'settled');
    assert.equal(d.previous, 1);
    assert.ok(d.bundles.some((b) => b.version === 1), 'the old version is still on disk');
  }
  await f.startHost(1);
  await when('all agree', 150, () => ['done', 'undone'].includes(f.state.rollout?.status ?? '') && all(f, f.state.accepted));
});

test('forged bundles and directives are refused', async (t) => {
  const f = await fleet(t);
  const stranger = ed25519().signer, agent = pool(2);
  t.after(() => agent.destroy());
  const harmful: Settings = { ...BASE, blockPrefix: '' };
  const submit = (bundle: unknown) => call(agent, f.controlPort, 'POST', '/submit', { bundle, lane: 'normal' }, 1000);
  assert.equal((await submit(signBundle(2, harmful, stranger))).status, 403);
  assert.equal((await submit({ ...signBundle(2, GOOD, f.author), settings: harmful })).status, 403);
  for (const [path, body] of [['/report', { node: 'c0n0' }], ['/cells', { c0: null }], ['/submit', { bundle: 5 }]] as const) {
    assert.equal((await call(agent, f.controlPort, 'POST', path, body, 1000)).status, 400, `malformed ${path}`);
  }

  // Now something else answers at the control plane's address.
  await f.control.kill();
  let forge = 0;
  const answer = (node: string) => {
    const body = { seq: 1e9, node, version: 2, attempt: 9, mode: 'keep' as const };
    const by = (s: typeof stranger): Directive => ({ ...body, sig: s.sign(directiveBody(body)) });
    // Odd: a stranger's directive for a genuine bundle. Even: a stolen control key, but settings the author never signed.
    return ++forge % 2 ? { directive: by(stranger), bundle: signBundle(2, GOOD, f.author) }
      : { directive: by(f.controlKey), bundle: { ...signBundle(2, GOOD, f.author), settings: harmful } };
  };
  const fake = await serve(f.controlPort, (_m, path, body) => ({ status: 200, body: path === '/report' ? answer(body.node) : {} }));
  t.after(() => { fake.closeAllConnections(); fake.close(); });
  await when('nodes met the forgeries', 40, () => f.hostStates.reduce((n, h) => n + h.rejected, 0) > 50);
  assert.ok(all(f, 1));
  for (const n of f.nodes.keys()) assert.ok(diskOf(f, n)?.seq !== 1e9);
});

test('a control plane killed in the middle of a rollout goes on after its restart', async (t) => {
  const f = await fleet(t);
  await f.release(GOOD);
  await when('second wave', 40, () => f.state.rollout?.wave === 1);
  await f.control.kill();
  await seconds(8); // longer than the nodes need to notice, shorter than the lease
  await f.startControl();
  await when('delivered', 90, () => f.state.accepted === 2 && all(f, 2));
  assert.equal(f.state.rollout?.status, 'done');
  assert.equal(f.undos.size, 0);
});

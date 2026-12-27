// The control plane as a real process. It holds its own signing key, but only the public half of the author's.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { bundleBody, signerOf, verifierOf, type Bundle } from '../config.ts';
import type { Report } from '../agent.ts';
import { Controller, firstControlDisk, type CellSeen, type ControlDisk, type Rollout } from '../controller.ts';
import type { NodeInfo } from '../fleet.ts';
import { Journal, slowest } from '../journal.ts';
import type { Policy } from '../policy.ts';
import type { Timing } from '../timing.ts';
import { beat, child, netErrors, serve, StallMeter } from './net.ts';

export interface ControlOrders {
  /** Wall-clock time that counts as zero for every process of the run. */
  epoch: number;
  port: number; journal: string; fsync: boolean; policy: Policy; timing: Timing; nodes: NodeInfo[]; first: Bundle;
  controlPrivate: string; authorPublic: string;
}
export interface ControlState { rollout: Rollout | null; accepted: number; stall: number; slowestSave: number; netErrors: Record<string, number> }

child<ControlOrders>(async (o) => {
  const now = (): number => Date.now() - o.epoch;
  const journal = new Journal<ControlDisk>(o.journal, o.fsync);
  const author = verifierOf(createPublicKey(o.authorPublic));
  const controller = new Controller({ policy: o.policy, timing: o.timing, nodes: o.nodes, signer: signerOf(createPrivateKey(o.controlPrivate)) },
    { save: (d) => journal.save(d) }, journal.load() ?? firstControlDisk(o.first), now());
  const known = new Set(o.nodes.map((n) => n.node)), cells = new Set(o.nodes.map((n) => n.cell));
  const stall = new StallMeter();

  // Nothing here checks who is calling, so the port must stay on this machine (see docs/design.md). Shapes are checked,
  // because one malformed report must not stop the process for everybody.
  const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const isReport = (r: any): r is Report => r !== null && typeof r === 'object' && ['version', 'previous', 'attempt', 'seq', 'received', 'util'].every((k) => number(r[k]))
    && ['settled', 'trial', 'probation'].includes(r.phase) && ['ok', 'sick', 'idle'].includes(r.health) && typeof r.up === 'boolean' && Array.isArray(r.replaced)
    && (r.undid === null || (typeof r.undid === 'object' && number(r.undid.version) && number(r.undid.attempt) && number(r.undid.ago) && typeof r.undid.why === 'string'));
  const isCells = (c: any): c is Record<string, CellSeen> => c !== null && typeof c === 'object'
    && Object.entries<any>(c).every(([k, v]) => cells.has(k) && number(v?.ratio) && number(v?.received));
  const malformed = { status: 400, body: { error: 'malformed' } };

  await serve(o.port, (method, path, body) => {
    switch (`${method} ${path}`) {
      case 'POST /report':
        if (!known.has(body?.node)) return { status: 404, body: { error: 'unknown node' } };
        if (!isReport(body)) return malformed;
        return { status: 200, body: controller.handle(body, now()) };
      case 'POST /submit': {
        const b = body?.bundle as Bundle | undefined;
        if (!b || !number(b.version) || typeof b.sig !== 'string' || b.settings === null || typeof b.settings !== 'object') return malformed;
        if (!author.verify(bundleBody(b), b.sig)) return { status: 403, body: { error: 'not signed by the author' } };
        try {
          return { status: 200, body: controller.submit(b, body.lane === 'emergency' ? 'emergency' : 'normal', now()) };
        } catch (e) { return { status: 409, body: { error: (e as Error).message } }; }
      }
      case 'POST /cells': if (!isCells(body)) return malformed; controller.observeCells(new Map(Object.entries(body))); return { status: 200, body: {} };
      case 'GET /status': return { status: 200, body: { ...controller.status(), stall: stall.worst, slowestSave: slowest.save, netErrors } satisfies ControlState };
      default: return { status: 404, body: { error: 'no such path' } };
    }
  });
  // Half a beat after the load balancer's report, so that each tick sees fresh numbers.
  beat(now, o.timing.heartbeat, o.timing.heartbeat / 2, () => controller.tick(now()));
});

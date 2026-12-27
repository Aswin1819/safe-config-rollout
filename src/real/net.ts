// Small helpers shared by the real processes: HTTP calls, an HTTP server, a stall meter and the start-up handshake.
import http from 'node:http';

export const HOST = '127.0.0.1';
/** With so few real requests, one beat is too short to judge anything. Every count covers this many beats. */
export const METER_BEATS = 3;

export interface Reply { status: number; body: any }
/** Network errors seen by this process, by code. ENOBUFS means the machine ran out of socket memory: the run is worthless. */
export const netErrors: Record<string, number> = {};

export const pool = (maxSockets: number): http.Agent => new http.Agent({ keepAlive: true, maxSockets, scheduling: 'lifo' });

export function call(agent: http.Agent, port: number, method: string, path: string, body: unknown, timeout: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const fail = (e: NodeJS.ErrnoException): void => {
      clearTimeout(timer);
      const code = e.code ?? 'OTHER';
      netErrors[code] = (netErrors[code] ?? 0) + 1;
      reject(e);
    };
    const req = http.request({
      agent, host: HOST, port, method, path,
      headers: data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c: string) => { text += c; }).on('error', fail).on('end', () => {
        clearTimeout(timer);
        try { resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); } catch (e) { reject(e); }
      });
    });
    // Windows keeps trying a closed port for about two seconds, so "nobody listens" shows up as a timeout too.
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('no answer in time'), { code: req.socket?.connecting ? 'NO_CONNECT' : 'TIMEOUT' }));
    }, timeout);
    req.on('error', fail).end(data);
  });
}

export type Handler = (method: string, path: string, body: any) => Reply;
/** Connections stay open far longer than any run, so a server never closes one just as it is being reused. */
export function serve(port: number, handle: Handler): Promise<http.Server> {
  const server = http.createServer({ keepAliveTimeout: 600_000 }, (req, res) => {
    let text = '';
    req.setEncoding('utf8').on('data', (c: string) => { text += c; if (text.length > 1e6) req.destroy(); }).on('end', () => {
      let out: Reply;
      try { out = handle(req.method!, req.url!, text ? JSON.parse(text) : null); } catch (e) { out = { status: 400, body: { error: (e as Error).message } }; }
      const data = JSON.stringify(out.body);
      res.writeHead(out.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }).end(data);
    });
  });
  return new Promise((resolve, reject) => { server.once('error', reject).listen(port, HOST, () => resolve(server)); });
}

/** Longest time, in ms, that the event loop came late to its turn. */
export class StallMeter {
  worst = 0;
  constructor() {
    let last = performance.now();
    setInterval(() => { const t = performance.now(); this.worst = Math.max(this.worst, t - last - 20); last = t; }, 20).unref();
  }
}

/**
 * Child side. The process loads its code, says it is ready and waits for its orders, so that a restart after a
 * fault takes effect at a chosen moment. Orders come over the parent's private channel, so keys never touch the disk.
 * If the parent goes away, so does the child.
 */
export function child<T>(main: (orders: T) => Promise<void>): void {
  process.on('disconnect', () => process.exit(0));
  process.once('message', (m) => {
    main(m as T).then(() => process.send!('listening'), (e) => { console.error(e); process.exit(1); });
  });
  process.send!('ready');
}

/** Calls `f` at phase + k * every, one call at a time. Turns that were missed are skipped. */
export function beat(now: () => number, every: number, phase: number, f: () => void | Promise<void>): () => void {
  let stopped = false, k = -1, timer: NodeJS.Timeout;
  const plan = (): void => {
    if (stopped) return;
    const t = now();
    // A timer may fire a little early. Never do the same turn twice.
    k = Math.max(k + 1, Math.ceil((t - phase) / every));
    timer = setTimeout(async () => { await f(); plan(); }, Math.max(0, phase + k * every - t));
  };
  plan();
  return () => { stopped = true; clearTimeout(timer); };
}

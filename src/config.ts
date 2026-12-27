// What a configuration is, what counts as well-formed, and who signed it.
import { createHash, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';

/** Every setting here is ordinary. Harm comes from what a legal value makes the node do, never from a "bad" flag. */
export interface Settings {
  /** Request rules. The node program reserves room for 200 of them and crashes above that. */
  rules: number;
  /** Buffer per request. Above 256 the node program leaks memory. */
  bodyBufferKb: number;
  /** How deeply each request is inspected. Deeper costs more CPU per request. */
  inspectDepth: number;
  /** Requests whose address starts with this are refused. null = refuse nothing. '' matches every address. */
  blockPrefix: string | null;
  /** Destinations the node's firewall lets it contact. */
  egress: string[];
  /** Uplink groups taken out of service for maintenance. */
  drain: string[];
  /** Time in ms after which the certificate for origin and control connections is no longer accepted. null = none. */
  certNotAfter: number | null;
  /** Filter that stops one particular attack. */
  attackFilter: boolean;
}

export const BASE: Settings = {
  rules: 60, bodyBufferKb: 64, inspectDepth: 1, blockPrefix: '203.0.',
  egress: ['origin', 'control', 'peers'], drain: [], certNotAfter: null, attackFilter: false,
};

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** The check every policy gets. It is about shape only, which is what lets a harmful value through. */
export function validate(s: Settings): string[] {
  const bad: string[] = [];
  if (!Number.isInteger(s.rules) || s.rules < 0) bad.push('rules');
  if (!Number.isInteger(s.bodyBufferKb) || s.bodyBufferKb < 1) bad.push('bodyBufferKb');
  if (!Number.isInteger(s.inspectDepth) || s.inspectDepth < 1) bad.push('inspectDepth');
  if (s.blockPrefix !== null && typeof s.blockPrefix !== 'string') bad.push('blockPrefix');
  if (!strings(s.egress)) bad.push('egress');
  if (!strings(s.drain)) bad.push('drain');
  if (s.certNotAfter !== null && !Number.isFinite(s.certNotAfter)) bad.push('certNotAfter');
  if (typeof s.attackFilter !== 'boolean') bad.push('attackFilter');
  return bad;
}

/**
 * What a node does with a value it knows it cannot use, decided per setting in advance.
 * stale: keep the last value. open: act as if the check were off. It only helps against values someone thought of.
 */
export const FALLBACK: { key: keyof Settings; unusable: (s: Settings) => boolean; do: 'stale' | 'open'; open?: unknown }[] = [
  { key: 'rules', unusable: (s) => s.rules > 200, do: 'stale' },
  // Refusing everybody is worse than letting a few unwanted requests in.
  { key: 'blockPrefix', unusable: (s) => s.blockPrefix === '', do: 'open', open: null },
  // A node that cannot reach the control plane cannot be repaired from there.
  { key: 'egress', unusable: (s) => !s.egress.includes('control') || !s.egress.includes('origin'), do: 'stale' },
];
export function usable(wanted: Settings, last: Settings): { settings: Settings; replaced: string[] } {
  const settings: Record<string, unknown> = { ...wanted };
  const replaced: string[] = [];
  for (const f of FALLBACK) {
    if (!f.unusable(wanted)) continue;
    settings[f.key] = f.do === 'stale' ? last[f.key] : f.open;
    replaced.push(f.key);
  }
  return { settings: settings as unknown as Settings, replaced };
}

/** A configuration, signed by its author. The control plane passes it on but cannot alter it. */
export interface Bundle { version: number; settings: Settings; sig: string }

/**
 * What the control plane wants one node to do, signed by the control plane.
 * trial: run it, and undo it yourself unless told otherwise in time. keep: this version is accepted.
 * seal: accepted, and the node also gives up its right to undo it, so that another change can build on it.
 */
export interface Directive { seq: number; node: string; version: number; attempt: number; mode: 'trial' | 'keep' | 'seal'; sig: string }

export interface Signer { sign(body: string): string }
export interface Verifier { verify(body: string, sig: string): boolean }

export const bundleBody = (b: Omit<Bundle, 'sig'>): string => JSON.stringify(['bundle', b.version, b.settings]);
export const directiveBody = (d: Omit<Directive, 'sig'>): string =>
  JSON.stringify(['directive', d.seq, d.node, d.version, d.attempt, d.mode]);

export function ed25519(): { signer: Signer; verifier: Verifier; publicPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { signer: signerOf(privateKey), verifier: verifierOf(publicKey), publicPem };
}
export const signerOf = (key: KeyObject): Signer => ({ sign: (b) => sign(null, Buffer.from(b), key).toString('base64') });
export const verifierOf = (key: KeyObject | string): Verifier => ({
  verify: (b, s) => verify(null, Buffer.from(b), key, Buffer.from(s, 'base64')),
});
/** Stand-in for the simulator only, where thousands of fleets must run quickly. It is not a signature. */
export const cheapSigner = (secret: string): Signer & Verifier => ({
  sign: (b) => `${secret}:${b.length}`,
  verify: (b, s) => s === `${secret}:${b.length}`,
});

/** Stable number in [0, 1) from text. Used where nodes must differ from each other without coordinating. */
export const spread = (text: string): number => createHash('sha256').update(text).digest().readUInt32BE(0) / 2 ** 32;

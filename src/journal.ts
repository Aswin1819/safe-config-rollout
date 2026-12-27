// One JSON value on disk that survives a crash at any moment: after a restart you get the old value or the new one, never a mix.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const nap = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Longest save in this process, in ms. Tells a slow disk from a busy processor. */
export const slowest = { save: 0 };

export class Journal<T> {
  readonly path: string;
  private readonly fsync: boolean;
  /** Without fsync a value still survives the death of the process, but not a power cut. */
  constructor(path: string, fsync = true) { this.path = path; this.fsync = fsync; }

  /**
   * Returns when the content is on disk and renamed. The old file stays whole until the new one is complete.
   * The folder itself is not flushed (Windows has no such call), so after a power cut the older value may be back.
   */
  save(value: T): void {
    const began = performance.now(), text = JSON.stringify(value), temp = `${this.path}.tmp`;
    const fd = openSync(temp, 'w');
    try { writeFileSync(fd, `${digest(text)}\n${text}`); if (this.fsync) fsyncSync(fd); } finally { closeSync(fd); }
    // On Windows a virus scanner may hold the file for a moment, which makes the rename fail.
    for (let i = 0; ; i++) {
      try { renameSync(temp, this.path); break; } catch (e) {
        if (i >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
        nap(5);
      }
    }
    slowest.save = Math.max(slowest.save, performance.now() - began);
  }

  /**
   * null = nothing was ever saved. A leftover temp file belongs to a save that never returned, so nobody acted on it:
   * it is used only when the main file is missing or damaged. If the main file is damaged and the temp is no help,
   * this throws, because starting from nothing would forget the way back.
   */
  load(): T | null {
    for (const p of [this.path, `${this.path}.tmp`]) {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, 'utf8'), cut = raw.indexOf('\n');
      if (cut > 0 && raw.slice(0, cut) === digest(raw.slice(cut + 1))) return JSON.parse(raw.slice(cut + 1)) as T;
    }
    if (existsSync(this.path)) throw new Error('saved state is damaged');
    return null;
  }
}

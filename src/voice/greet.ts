// The lines she opens a call with (#0119). Her own voice for each is made once, the first time it is used, and kept; from
// then on the line is played the moment a call connects, without waiting for the voice worker or the model. A kept voice
// is one file, named by the voice, the model and the words together: another voice or another line is another file, so a
// kept voice is never the wrong one. Nothing here talks to the voice service; the session hands over what the worker voiced.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.ts";

export class GreetCache {
  private n = 0;
  private nOut = 0;
  private readonly dir: string;
  private readonly key: string;
  private readonly lines: readonly string[];
  /** the lines a call she makes opens with (#0135); none given = the same lines */
  private readonly outLines: readonly string[];
  private readonly log: Pick<Logger, "info" | "warn">;

  constructor(dir: string, key: string, lines: readonly string[], log: Pick<Logger, "info" | "warn">, outLines: readonly string[] = []) {
    this.dir = dir; this.key = key; this.lines = lines; this.log = log; this.outLines = outLines;
  }

  private file(text: string): string {
    return join(this.dir, `${createHash("sha1").update(`${this.key}\n${text}`).digest("hex").slice(0, 16)}.pcm`);
  }

  /** The next line in turn, and its voice (24 kHz PCM16) when it was kept; out: of the lines for a call she makes (#0135) */
  next(o: { out?: boolean } = {}): { text: string; pcm: Buffer | null } {
    const text = o.out && this.outLines.length ? this.outLines[this.nOut++ % this.outLines.length]! : this.lines[this.n++ % this.lines.length]!;
    try {
      const pcm = readFileSync(this.file(text));
      return { text, pcm: pcm.length ? pcm : null };
    } catch { return { text, pcm: null }; }
  }

  /** The lines with no voice kept yet, in order, both sets (a call tops them up, one at a time, once it is quiet) */
  missing(): string[] {
    return [...this.lines, ...this.outLines.filter((t) => !this.lines.includes(t))].filter((text) => { try { return readFileSync(this.file(text)).length === 0; } catch { return true; } });
  }

  /** A line the boot-time voicing failed on or got too short a voice for: marked for today, not tried again today (#0137, review0137 C) */
  private failFile(text: string, day: string): string { return `${this.file(text)}.failed-${day}`; }
  failedToday(text: string, now = new Date()): boolean {
    try { readFileSync(this.failFile(text, now.toISOString().slice(0, 10))); return true; } catch { return false; }
  }
  markFailed(text: string, now = new Date()): void {
    try { mkdirSync(this.dir, { recursive: true }); writeFileSync(this.failFile(text, now.toISOString().slice(0, 10)), ""); }
    catch (e) { this.log.warn("voice greet: could not mark a line", { error: String(e).slice(0, 200) }); }
  }

  /** Keep a line's voice; nothing (and no file) for an empty one */
  save(text: string, pcm: Buffer): void {
    if (!pcm.length) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const f = this.file(text), tmp = `${f}.tmp`;
      writeFileSync(tmp, pcm);
      renameSync(tmp, f);
      this.log.info("voice greet kept", { bytes: pcm.length });
    } catch (e) { this.log.warn("voice greet: could not keep a line", { error: String(e).slice(0, 200) }); }
  }
}

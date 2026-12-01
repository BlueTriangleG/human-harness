// The opener lines with no voice kept yet, voiced once when hhd starts (#0137, 11-28 21:55: the first outbound call after the
// outbound set was added had nothing kept, so the opener had to be voiced live by the worker — slow, and the window in which
// he spoke over it and the call went silent). One worker, one line at a time, run on a quiet machine; the moment a call comes
// it is stopped (a call has the worker; two are not loaded at once). What a call tops up by itself stays as it was.
import type { Logger } from "../log.ts";
import type { VoiceWorker } from "./worker.ts";

const BYTES_PER_MS = 48;       // 24 kHz PCM16
const LINE_MAX_MS = 20_000;    // a line the voice does not finish in this long is given up on
const READY_MAX_MS = 60_000;

export interface PrefillDeps {
  cache: { missing(): string[]; save(text: string, pcm: Buffer): void; failedToday?(text: string): boolean; markFailed?(text: string): void };
  makeWorker: () => VoiceWorker;
  log: Pick<Logger, "info" | "warn">;
}

export interface Prefill { stop(): Promise<void>; done: Promise<void> }

export function prefillGreetings(d: PrefillDeps): Prefill | null {
  const todo = d.cache.missing().filter((t) => !d.cache.failedToday?.(t));   // one that failed today is not tried again today (review0137 C)
  if (!todo.length) return null;
  let stopped = false;
  const worker = d.makeWorker();
  let closing: Promise<void> | null = null;   // stop() and the end of the run both close it: once
  const closeWorker = (): Promise<void> => (closing ??= worker.close().catch(() => {}));
  let cur: { id: number; parts: Buffer[]; end: (ok: boolean) => void } | null = null;
  worker.onAudio((chunk, pcm) => { if (cur && chunk === cur.id) cur.parts.push(Buffer.from(pcm)); });
  worker.onEvent((e) => {
    if (!cur) return;
    if (e.ev === "tts_done" && e.chunk === cur.id) cur.end(true);
    else if (e.ev === "error" && e.code === "tts") cur.end(false);
  });
  const timeout = <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> => new Promise((res, rej) => {
    const t = setTimeout(() => res("timeout"), ms);
    t.unref();
    p.then((v) => { clearTimeout(t); res(v); }, (e: unknown) => { clearTimeout(t); rej(e); });
  });
  const run = async (): Promise<void> => {
    try {
      const r = await timeout(worker.ready, READY_MAX_MS);
      if (r === "timeout") { d.log.warn("voice prefill: the worker was not ready in time"); return; }
      let kept = 0;
      for (const [i, text] of todo.entries()) {
        if (stopped) return;
        const parts: Buffer[] = [];
        const finished = new Promise<boolean>((res) => { cur = { id: 900_000 + i, parts, end: res }; });
        worker.send({ op: "say", chunk: 900_000 + i, text });
        worker.send({ op: "say_end" });
        const ok = await timeout(finished, LINE_MAX_MS);
        cur = null;
        if (stopped) return;
        const pcm = Buffer.concat(parts);
        if (ok !== true) { d.cache.markFailed?.(text); d.log.warn("voice prefill: a line was not voiced, the rest are left to a call", { why: ok === "timeout" ? "timeout" : "error" }); return; }
        if (pcm.length < Array.from(text).length * 60 * BYTES_PER_MS) { d.log.warn("voice prefill: a line's voice too short for its words, not kept", { bytes: pcm.length }); d.cache.markFailed?.(text); continue; }
        d.cache.save(text, pcm);
        kept++;
      }
      d.log.info("voice prefill: done", { kept, of: todo.length });
    } catch (e) { d.log.warn("voice prefill: failed", { error: String(e).slice(0, 200) }); }
    finally { await closeWorker(); }
  };
  const done = run();
  d.log.info("voice prefill: started", { lines: todo.length });
  return { done, stop: async () => { stopped = true; cur?.end(false); await Promise.race([closeWorker(), new Promise<void>((r) => setTimeout(r, 1_500).unref())]); } };
}

// Which WhatsApp Web version the bridge announces, and how long it waits before connecting again. No baileys import:
// main.ts and link.ts hand in baileys' fetchLatestWaWebVersion.
//
// #0161: baileys pins a WA Web version in its code (7.0.0-rc14: 2.3000.1043857760). From 2026-11-30 22:46Z WhatsApp
// answered that version with <failure reason="405"> (client_too_old), at login and at linking, and no baileys release
// had a newer one. So the version is read from web.whatsapp.com (what fetchLatestWaWebVersion does), with a recent
// one below when that fails. A 405 is not a logout: the login on disk stays good and works again with a newer version.

export type Version = [number, number, number];
/** baileys' fetchLatestWaWebVersion: isLatest is false when it could not read the live version and fell back to its own */
export type FetchVersion = () => Promise<{ version: readonly number[]; isLatest: boolean }>;

/** WhatsApp closes the connection with this when the announced version is too old */
export const TOO_OLD = 405;
/** web.whatsapp.com's client_revision on 2026-12-01, accepted then; used when the live one cannot be read */
export const FALLBACK_VERSION: Version = [2, 3000, 1056665813];

const valid = (v: readonly number[]): v is Version => v.length === 3 && v.every((n) => Number.isInteger(n) && n > 0);
const newer = (a: Version, b: Version): boolean => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] >= b[2];

/** The version to announce: looked up once, kept for ttlMs, looked up again when forced (after a 405) */
export class WaVersion {
  private kept?: { v: Version; at: number };
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetch: FetchVersion;
  constructor(fetch: FetchVersion, o: { now?: () => number; ttlMs?: number; timeoutMs?: number } = {}) {
    this.fetch = fetch;
    this.now = o.now ?? Date.now;
    this.ttlMs = o.ttlMs ?? 6 * 3600_000;
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  async get(force = false): Promise<Version> {
    if (!force && this.kept && this.now() - this.kept.at < this.ttlMs) return this.kept.v;
    const v = await this.lookUp();
    this.kept = { v, at: this.now() };
    return v;
  }

  private async lookUp(): Promise<Version> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([
        this.fetch(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), this.timeoutMs); }),
      ]);
      const v = [...r.version];
      return r.isLatest && valid(v) && newer(v, FALLBACK_VERSION) ? v : FALLBACK_VERSION;
    } catch {
      return FALLBACK_VERSION;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * How long to wait before connecting again after the attempt-th close in a row (0 for the first): 3 s, doubling, at
 * most 5 minutes; a 405 at least 30 s, so a refused version is not hammered every few seconds. Plus up to a fifth.
 */
export function reconnectDelay(attempt: number, code: number | undefined, random: () => number = Math.random): number {
  const base = code === TOO_OLD ? 30_000 : 3_000;
  const cap = 300_000;
  const d = Math.min(base * 2 ** Math.min(attempt, 20), cap);
  return Math.min(Math.round(d * (1 + random() / 5)), cap);
}

// Settings → environment, version: the owner upgrades this machine's HH from npm, or puts the kept one back, the way
// npx human-harness does (src/upgrade.ts; behind the owner's token). Only for an HH npx installed. It changes the code of
// every role running from it; the run is a process of its own and its end is read from files, so the console, restarted
// on the new code, still says how it went.
import { latestOnNpm, startRollback, startUpgrade, upgradable, upgradeState, type Where } from "../../upgrade.ts";
import type { Translate } from "../lang/index.ts";
import { ok } from "./types.ts";
import type { Reply, Routes, Site } from "./types.ts";

export interface UpgradeOptions {
  /** the role's state folder (a role its deploys update is not upgraded here); tests: an install folder and a PATH of their own */
  where?: Partial<Where>;
}
export const UPGRADE_WRITES = ["/api/upgrade", "/api/upgrade/rollback"];

export function upgradeRoutes(site: Site): Routes {
  const o = site.o.upgrade;
  if (!o) return {};
  // ?latest=1: npm asked now for its newest version (the page's "check npm"; nothing else here goes to the network)
  return { "/api/upgrade": async ({ q }) => ok({ ...upgradable(o.where), state: upgradeState(o.where), ...(q.get("latest") === "1" ? { latest: await latestOnNpm() } : {}) }) };
}

/** POST /api/upgrade { to, lang }: to the version npm has (newer than this one); POST /api/upgrade/rollback { lang } */
export function upgradeWrite(o: UpgradeOptions, path: string, body: Record<string, unknown>, tx: Translate): Reply {
  const lang = body.lang === "zh" ? "zh" : "en";
  const r = path === "/api/upgrade/rollback" ? startRollback(lang, o.where) : startUpgrade(typeof body.to === "string" ? body.to : "", lang, o.where);
  return r.ok ? ok(r) : { code: r.why === "running" ? 409 : 400, body: { error: tx(`api.upgrade.${r.why}`), why: r.why } };
}

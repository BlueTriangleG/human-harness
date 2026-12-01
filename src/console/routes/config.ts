// Settings → environment: the role's instance config as the page shows and changes it (src/config-write.ts: the keys the
// owner's app may change, each checked; the file kept as it was beside it, a repair log line without values, and hhd
// restarting once calm to take it up). Of Claude Code's environment the page sees the names, never the values. And a
// restart the owner asks for with nothing changed: hhd takes it the same way, once calm (askRestart).
// The evening reflection's list is a file in the role's workspace, not config: read and replaced whole here (src/reflect.ts),
// only over the version the owner looked at (a list the role changed meanwhile is not overwritten); no restart.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { askRestart, knownModels, writeConfig } from "../../config-write.ts";
import type { Config } from "../../config.ts";
import { REFLECT_DEFAULTS, readTopics, writeTopics } from "../../reflect.ts";
import type { Translate } from "../lang/index.ts";
import { ok } from "./types.ts";
import type { Reply, Routes, Site } from "./types.ts";

export interface ConfigOptions {
  /** the role's config as its file says now (main.ts reads it again each time: a change shows at once) */
  load: () => Config;
  /** the instance file (default HH_CONFIG, as the role's jobs are started with) */
  file?: string;
}
export const CONFIG_WRITES = ["/api/config", "/api/restart", "/api/reflect/topics"];
/** a list longer than this is not a list of topics */
const TOPICS_MAX = 20_000;

/** the list as it is now: where (relative to the workspace), its text ("" when there is none) and the version a save must be over */
function topicsNow(c: Config): { file: string; path: string; there: boolean; text: string; version: string } {
  const file = c.schedule.reflect?.file ?? REFLECT_DEFAULTS.file;
  const path = join(c.workspace, file);
  const there = existsSync(path);
  const text = there ? readFileSync(path, "utf8") : "";
  return { file, path, there, text, version: there ? createHash("sha256").update(text).digest("hex") : "none" };
}

export function configRoutes(site: Site): Routes {
  const o = site.o.config;
  if (!o) return {};
  return {
    "/api/config": () => {
      const c = o.load();
      const r = { ...REFLECT_DEFAULTS, ...c.schedule.reflect };
      return ok({
        models: { opus: c.models.opus, sonnet: c.models.sonnet, haiku: c.models.haiku }, known: knownModels(c),
        envNames: Object.keys(c.kernel.env),
        timezone: c.schedule.timezone, nightSleep: c.schedule.nightSleep, focusSlots: c.schedule.focusSlots,
        focusMinutes: c.schedule.focusMinutes, wanderEveryMinutes: c.schedule.wanderEveryMinutes, lang: c.lang ?? null,
        reflect: { enabled: r.enabled === true, leadMinutes: r.leadMinutes, minutes: r.minutes },
        writable: !!(o.file ?? process.env.HH_CONFIG),
      });
    },
    "/api/reflect/topics": () => {
      const { file, there, text, version } = topicsNow(o.load());
      return ok({ file, there, text, version });
    },
  };
}

/** POST /api/config { changes: { key: value, … } }: one key, or a few that go together; all checked before any is written.
 *  POST /api/restart: once calm. POST /api/reflect/topics { text, version }: the list replaced, if it is still that version */
export async function configWrite(o: ConfigOptions, path: string, body: Record<string, unknown>, tx: Translate): Promise<Reply> {
  if (path === "/api/restart") { askRestart(o.load().stateDir); return ok({ ok: true, restart: "calm" }); }
  if (path === "/api/reflect/topics") {
    const { text, version } = body;
    if (typeof text !== "string" || typeof version !== "string" || text.length > TOPICS_MAX) return { code: 400, body: { error: tx("api.badBody") } };
    const now = topicsNow(o.load());
    // changed since the owner read it (the role edits it too): nothing written, the list as it is now back to look at again
    if (version !== now.version) return { code: 409, body: { error: tx("api.topicsChanged"), why: "changed", text: now.text, version: now.version } };
    writeTopics(now.path, text);
    const after = topicsNow(o.load());
    return ok({ ok: true, version: after.version, topics: readTopics(now.path).length });
  }
  const changes = body.changes;
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) return { code: 400, body: { error: tx("api.badBody") } };
  const r = await writeConfig(o.load(), changes as Record<string, unknown>, { by: "owner-app", ...(o.file ? { file: o.file } : {}) });
  if (r.ok) return ok(r);
  return { code: r.why === "no-config" ? 409 : 400, body: { error: tx(`api.config.${r.why}`, { key: r.key ?? "", detail: r.detail ?? "" }), why: r.why, ...(r.key ? { key: r.key } : {}) } };
}

// Settings → environment: what the role needs around it, as HH reads it (src/env.ts envReadout, its own sentences in the
// viewer's language). A read is the light one (no process started, nothing over the network) unless the owner asks for
// the heavy items too (?deep=1: Claude Code's version and login, each module's own check, the system's jobs, npm).
import { request } from "../../control.ts";
import { ok } from "./types.ts";
import type { Routes, Site } from "./types.ts";
import type { EnvItem, EnvReadout, envReadout } from "../../env.ts";

type ReadOptions = NonNullable<Parameters<typeof envReadout>[1]>;
export interface EnvOptions {
  /** envReadout for this role, as the console reads it (main.ts) */
  read: (o: Omit<ReadOptions, "self">) => Promise<EnvReadout>;
}

const statusOf = (sockPath: string): Promise<ReadOptions["status"]> =>
  request(sockPath, { cmd: "status" }, 3_000).then((s) => s as ReadOptions["status"], () => null);
const langOf = (q: URLSearchParams): string | undefined => (/^[a-z]{2}$/.test(q.get("lang") ?? "") ? q.get("lang")! : undefined);

/** the light reading's broken items, read at most once a minute a language: the bar across the top, the summary's needsYou */
const kept = new WeakMap<EnvOptions, Map<string, { at: number; items: Promise<EnvItem[]> }>>();
export function envBroken(o: EnvOptions, sockPath: string, now: number, lang?: string): Promise<EnvItem[]> {
  const mine = kept.get(o) ?? new Map<string, { at: number; items: Promise<EnvItem[]> }>();
  kept.set(o, mine);
  const k = mine.get(lang ?? "");
  if (k && now - k.at < 60_000) return k.items;
  const items = statusOf(sockPath).then((status) => o.read({ status, ...(lang ? { lang } : {}) }))
    .then((r) => r.items.filter((i) => i.state === "broken"), () => []);
  mine.set(lang ?? "", { at: now, items });
  return items;
}

export function envRoutes(site: Site): Routes {
  const o = site.o.env;
  if (!o) return {};
  return {
    "/api/env": async ({ q }) => {
      const lang = langOf(q);
      // fresh: the owner checks again after setting something right, so a deep read finished a moment ago is not reused
      return ok(await o.read({ deep: q.get("deep") === "1", ...(q.get("fresh") === "1" ? { fresh: true } : {}), status: await statusOf(site.o.sockPath), ...(lang ? { lang } : {}) }));
    },
    "/api/env/broken": async ({ q }) => ok({ items: await envBroken(o, site.o.sockPath, site.now(), langOf(q)) }),
  };
}

// Settings → environment, channels: the owner connects, pairs, restarts and disconnects the role's bridged channels, and
// deletes a disconnected one's login (src/channels/manage.ts, all behind the owner's token). What comes back: never a
// secret; ids and numbers by their last four, all of them only when the owner asks (who); WhatsApp's pairing code only in
// the answer to the write that asked for it, kept nowhere.
import { readFileSync } from "node:fs";
import type { Config } from "../../config.ts";
import type { ServiceManager } from "../../services/index.ts";
import { bridgeFile } from "../../channels/setup.ts";
import { channelsState, connectChannel, deleteLogin, disconnectChannel, installState, lastFour, pairingState, restartChannel, startInstall, startPairing, stopPairing } from "../../channels/manage.ts";
import type { Translate } from "../lang/index.ts";
import { fail, ok } from "./types.ts";
import type { Reply, Routes, Site } from "./types.ts";

export interface ChannelOptions {
  /** the role's config as its file says now (main.ts) */
  load: () => Config;
  /** tests: an install that runs nothing, a service manager that stops nothing */
  install?: () => Promise<{ lines: string[]; failed: boolean }>;
  svc?: ServiceManager;
}
export const CHANNEL_WRITES = ["/api/channels/connect", "/api/channels/install", "/api/channels/pair", "/api/channels/pair/stop", "/api/channels/restart", "/api/channels/disconnect", "/api/channels/delete", "/api/channels/who"];

const NAME = /^[\w-]{1,40}$/;
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean) : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** who may write to a channel, from its bridge's own file (never its secret) */
const allowOf = (cfg: Config, name: string): { dm: string[]; group: string[] } => {
  try {
    const f = JSON.parse(readFileSync(bridgeFile(cfg.stateDir, name), "utf8")) as { allowFrom?: unknown; groupAllowFrom?: unknown };
    return { dm: ids(f.allowFrom), group: ids(f.groupAllowFrom) };
  } catch { return { dm: [], group: [] }; }
};

export function channelRoutes(site: Site): Routes {
  const o = site.o.channels;
  if (!o) return {};
  return {
    "/api/channels": async () => {
      const cfg = o.load();
      const channels = await channelsState(cfg);
      return ok({
        channels: channels.map((c) => {
          const who = allowOf(cfg, c.name);
          return {
            ...c, configured: cfg.channels[c.name]?.via === "bridge", who: { dm: who.dm.map(lastFour), group: who.group.map(lastFour) },
            ...(c.app === "whatsapp" ? { pairing: pairingState(cfg, c.name) } : {}),
          };
        }),
        install: installState(cfg),
      });
    },
  };
}

/** a channel write; answers as the functions do, why in the page's language where it is one of ours */
export async function channelWrite(o: ChannelOptions, path: string, body: Record<string, unknown>, tx: Translate): Promise<Reply> {
  const cfg = o.load();
  const name = str(body.name);
  if (name !== undefined && !NAME.test(name)) return fail(400, tx("api.channelName"));
  const done = (r: { ok: boolean; why?: string } & Record<string, unknown>): Reply => (r.ok ? ok(r) : { code: 400, body: { error: r.why ?? "", ...r } });
  switch (path) {
    case "/api/channels/connect": {
      const app = body.app === "qq" || body.app === "whatsapp" ? body.app : null;
      if (!app) return fail(400, tx("api.channelApp"));
      return done(connectChannel(cfg, app, {
        allow: ids(body.allow), groupAllow: ids(body.groupAllow), ...(str(body.ownerId) ? { ownerId: str(body.ownerId)! } : {}), ...(name ? { name } : {}),
        ...(app === "qq" && str(body.appId) ? { appId: str(body.appId)! } : {}), ...(app === "qq" && str(body.appSecret) ? { appSecret: str(body.appSecret)! } : {}),
      }, { by: "owner-app", reload: o.load, ...(o.install ? { install: o.install } : {}) }));
    }
    case "/api/channels/install": return done(startInstall(cfg, { reload: o.load, ...(o.install ? { install: o.install } : {}) }));
    case "/api/channels/pair": {
      const phone = str(body.phone)?.replace(/[\s()-]/g, "");
      if (!phone || !/^\+?\d{6,15}$/.test(phone)) return fail(400, tx("api.channelPhone"));
      return done(await startPairing(cfg, phone, name ? { name } : {}));
    }
    case "/api/channels/pair/stop": return ok({ ok: true, stopped: stopPairing(cfg, name) });
    case "/api/channels/restart": return name ? done(restartChannel(cfg, name)) : fail(400, tx("api.channelName"));
    case "/api/channels/disconnect": return name ? done(await disconnectChannel(cfg, name, { by: "owner-app", ...(o.svc ? { svc: o.svc } : {}) })) : fail(400, tx("api.channelName"));
    // deleting a login asks the page to say which once more (confirm: the channel's name): a page that calls this by mistake deletes nothing
    case "/api/channels/delete":
      if (!name) return fail(400, tx("api.channelName"));
      if (body.confirm !== name) return fail(400, tx("api.channelConfirm"));
      return done(await deleteLogin(cfg, name, { by: "owner-app" }));
    // every number of who may write, when the owner asks to see them (the read gives their last four)
    case "/api/channels/who": return name ? ok({ ok: true, ...allowOf(cfg, name) }) : fail(400, tx("api.channelName"));
  }
  return fail(404, tx("api.notFound"));
}

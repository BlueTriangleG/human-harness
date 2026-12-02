// The Teams bridge: one process that watches one Teams channel, and the private chats when allowFrom is set, as the role's own Microsoft 365 account (bridge/teams/graph.ts)
// and serves it to hhd and hh send through src/channels/bridge.ts. No dependencies of its own: Graph over fetch.
//   HH_CONFIG=<the role's config> node bridge/teams/main.ts [channel name, default teams]
// Its own file <stateDir>/channels/<name>.json (0600): { tenant, clientId, team, channel, auth, allowFrom, groupAllowFrom };
// auth is the login file hh channels link teams writes (the refresh token, 0600); <name>.seen.json beside it is what the
// watch has handed on.
import { dirname, join } from "node:path";
import { badTarget, runBridge } from "../../src/channels/bridge.ts";
import type { Channel, Delivered, InboundMessage } from "../../src/channels/types.ts";
import type { Logger } from "../../src/log.ts";
import { GraphError, scopesFor, Tokens, Watch, type Allow, type Fetch } from "./graph.ts";

export interface Own extends Allow { tenant: string; clientId: string; team: string; channel: string; auth: string; media?: string }

const EVERY_MS = 10_000;

export function teams(name: string, own: Own, seenFile: string, log: Pick<Logger, "info" | "warn">, o: { fetch?: Fetch; wait?: (ms: number) => Promise<void> } = {}): Channel {
  const f = o.fetch ?? fetch, wait = o.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const tokens = new Tokens(f, own.tenant, own.clientId, own.auth, scopesFor(own));
  const watch = new Watch(f, tokens, own, own, name, seenFile);
  let open = false, running = false;
  return {
    get connected(): boolean { return open; },
    get down(): string | undefined { return tokens.lapsed ? "signed out" : undefined; },
    async start(onMessage: (m: InboundMessage) => void): Promise<void> {
      running = true;
      void (async () => {
        while (running) {
          let pause = EVERY_MS;
          try {
            for (const m of await watch.poll()) { onMessage(m); watch.taken(m.messageId); }
            if (!open) log.info("connected");
            open = true;
          } catch (e) {
            if (open) log.warn("poll failed", { error: String(e).slice(0, 200) });
            open = false;
            pause = e instanceof GraphError && e.kind === "rate" ? e.after : 60_000;
          }
          await wait(pause);
        }
      })();
    },
    stop: async () => { running = false; },
    async send(m): Promise<Delivered> {
      if (m.media) return { ok: false, out: "Teams: only text can be sent there for now" };
      const id = await watch.post(m.target, m.text);
      return id === null ? badTarget(m.target) : { ok: true, out: JSON.stringify({ messageId: id }) };
    },
  };
}

if (import.meta.main) await runBridge<Own>(process.argv[2] ?? "teams", (own, o) => teams(process.argv[2] ?? "teams", own, join(dirname(o.quotes), `${process.argv[2] ?? "teams"}.seen.json`), o.log));

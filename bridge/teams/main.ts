// The Teams bridge: one process that watches the Teams channels the role's own Microsoft 365 account is in, and its private chats when allowFrom is set (bridge/teams/graph.ts),
// and serves it to hhd and hh send through src/channels/bridge.ts. No dependencies of its own: Graph over fetch.
// What is put to the role (an @mention, its threads, its private chats) goes to hhd as a message; the channel's other
// messages go to hhd's gate as sense events (docs/contracts/senses.md, src "teams"), which decides whether the role sees them.
//   HH_CONFIG=<the role's config> node bridge/teams/main.ts [channel name, default teams]
// Its own file <stateDir>/channels/<name>.json (0600): { tenant, clientId, auth, allowFrom, groupAllowFrom, team?, channel? }
// (team, channel: keep to that team or that channel; unset, every channel it is in);
// auth is the login file hh channels link teams writes (the refresh token, 0600); <name>.seen.json beside it is what the
// watch has handed on.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { dirname, extname, join } from "node:path";
import { badTarget, runBridge, withAttachments } from "../../src/channels/bridge.ts";
import type { Channel, Delivered, InboundMessage } from "../../src/channels/types.ts";
import type { Logger } from "../../src/log.ts";
import { G } from "../../src/lang/index.ts";
import { GraphError, scopesFor, Tokens, Watch, type Allow, type Fetch, type Heard, type Image, type Said, type Where } from "./graph.ts";

export interface Own extends Allow, Where { clientId: string; auth: string; media?: string }

/** What can go inside a message: images, by their file's ending */
const IMAGE: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif" };
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif" };
/** Graph refuses a message much past a few MB (a 5.8 MB picture was a 400): a bigger image goes as a JPEG at most 2048 pixels a side */
const MAX_IMAGE = 2 * 1024 * 1024;

/** The image at path, ready to go inside a message: made smaller with macOS's sips when it is too big; a message why not when it cannot be */
export function imageAt(path: string): Image | string {
  const type = IMAGE[extname(path).toLowerCase()];
  if (!type) return "Teams: only an image (png, jpg, gif) can go inside a message there, not other files";
  let data: Buffer;
  try { data = readFileSync(path); } catch { return `Teams: cannot read ${path}`; }
  if (data.length <= MAX_IMAGE) return { data, type };
  const dir = mkdtempSync(join(tmpdir(), "teams-image-")), out = join(dir, "small.jpg");
  try {
    execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", "-Z", "2048", path, "--out", out], { stdio: "ignore", timeout: 60_000 });
    const small = readFileSync(out);
    return small.length <= MAX_IMAGE ? { data: small, type: "image/jpeg" } : "Teams: the image is too big to go inside a message, even made smaller";
  } catch { return "Teams: the image is too big to go inside a message, and could not be made smaller"; }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

/** A round every ten seconds, and no faster than a second per channel watched (Graph throttles an app per organization) */
const EVERY_MS = 10_000, PER_CHANNEL_MS = 1_000;

/** A sense event (docs/contracts/senses.md section 2) for a message heard in passing; channel: what HH calls this Teams */
export function senseOf(channel: string, h: Heard): Record<string, unknown> {
  const where = h.where;
  const flat = h.text.replace(/\s*\n\s*/g, " / "), cut = flat.length > 300;
  const said = cut ? `${flat.slice(0, 300)}…` : flat;
  return {
    src: "teams", id: h.id, conv: where, sender: h.who, isGroup: true, mentionsMe: false,
    text: h.about ? G.teams.heardReply(h.who, where, h.about, said) : G.teams.heard(h.who, where, said),
    do: G.teams.answer(channel, h.thread), ...(cut ? { body: h.text } : {}),
  };
}

/** Hand sense events to hhd (the control command sense, as hh sense does); settles once hhd has them */
export function senseTo(socket: string): (events: Array<Record<string, unknown>>) => Promise<void> {
  return (events) => new Promise((ok, fail) => {
    const s = createConnection(socket);
    let buf = "";
    s.setTimeout(10_000, () => s.destroy(new Error("hhd did not answer")));
    s.on("connect", () => s.write(`${JSON.stringify({ cmd: "sense", text: "", events })}\n`));
    s.on("data", (c) => {
      buf += String(c);
      if (!buf.includes("\n")) return;
      s.end();
      const r = JSON.parse(buf.slice(0, buf.indexOf("\n"))) as { ok?: boolean; error?: string };
      if (r.ok) ok(); else fail(new Error(r.error ?? "hhd refused"));
    });
    s.on("error", fail);
  });
}

export function teams(name: string, own: Own, seenFile: string, log: Pick<Logger, "info" | "warn">, o: { fetch?: Fetch; wait?: (ms: number) => Promise<void>; sense?: (events: Array<Record<string, unknown>>) => Promise<void>; media?: string } = {}): Channel {
  const f = o.fetch ?? fetch, wait = o.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))), sense = o.sense ?? (async () => {});
  const tokens = new Tokens(f, own.tenant, own.clientId, own.auth, scopesFor(own));
  const watch = new Watch(f, tokens, own, own, name, seenFile);
  let open = false, running = false, watched = 0;
  /** The images in a message saved to the media directory, their paths added to its text (as the other bridges hand attachments on) */
  const fetched = async ({ images, ...m }: Said): Promise<InboundMessage> => {
    if (!images?.length || !o.media) return m;
    const files: string[] = [];
    for (const [i, url] of images.entries()) {
      try {
        const got = await watch.image(url);
        if (!got) continue;
        const file = join(o.media, `${m.messageId.replace(/[^A-Za-z0-9_-]/g, "")}-${i}.${EXT[got.type] ?? "img"}`);
        writeFileSync(file, got.data);
        files.push(file);
      } catch (e) { log.warn("image download failed", { error: String(e).slice(0, 200) }); }
    }
    return { ...m, text: withAttachments(m.text, files) };
  };
  return {
    get connected(): boolean { return open; },
    get down(): string | undefined { return tokens.lapsed ? "signed out" : undefined; },
    async start(onMessage: (m: InboundMessage) => void): Promise<void> {
      running = true;
      void (async () => {
        while (running) {
          let pause = Math.max(EVERY_MS, watch.watching * PER_CHANNEL_MS);
          try {
            const got = await watch.poll();
            if (watch.watching !== watched) log.info("watching", { channels: (watched = watch.watching) });
            for (const m of got.say) { onMessage(await fetched(m)); watch.taken(m.messageId); }
            if (got.heard.length) {
              // not taken until hhd has them: hhd down, they are offered again next round (the gate drops a repeat by its id)
              try { await sense(got.heard.map((h) => senseOf(name, h))); for (const h of got.heard) watch.taken(h.id); }
              catch (e) { log.warn("hhd did not take what was heard; again next round", { error: String(e).slice(0, 200) }); }
            }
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
      const image = m.media ? imageAt(m.media) : undefined;
      if (typeof image === "string") return { ok: false, out: image };
      const id = await watch.post(m.target, m.text, image);
      return id === null ? badTarget(m.target) : { ok: true, out: JSON.stringify({ messageId: id }) };
    },
  };
}

if (import.meta.main) {
  const name = process.argv[2] ?? "teams";
  // o.quotes is <stateDir>/channels/<name>.quotes.json: the seen file beside it, hhd's control socket at <stateDir>/hh.sock
  await runBridge<Own>(name, (own, o) => teams(name, own, join(dirname(o.quotes), `${name}.seen.json`), o.log, { sense: senseTo(join(dirname(dirname(o.quotes)), "hh.sock")), media: o.media }));
}

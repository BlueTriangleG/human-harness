// Microsoft Teams through Microsoft Graph, as the role's own Microsoft 365 account (delegated permissions, device code
// sign-in, no secret, no public endpoint): the sign-in, the tokens, and the channels the account is in, watched by polling.
// No SDK: fetch only, injected, so it is tested without the network. The channel's own file names the organization
// (tenant), optionally one team or one channel to keep to, and the Entra app (clientId, a public client: "Allow public
// client flows" on, no redirect URI); the login file holds the refresh token (0600). HH's Teams targets:
// "thread:<team id>/<channel id>/<root message id>" (a reply in that thread), "channel:<channel name or id>" (a new post
// there), and a sign-in name (name@company: a private chat with that person).
import { readFileSync, writeFileSync } from "node:fs";
import type { InboundMessage } from "../../src/channels/types.ts";

export type Fetch = typeof fetch;
/** What the role's account may do: post and read channel messages, see the team, the channel and people's names */
export const SCOPES = "ChannelMessage.Send ChannelMessage.Read.All Team.ReadBasic.All Channel.ReadBasic.All User.ReadBasic.All offline_access";
/** What it asks for: with private chats on (allowFrom set) its own chats too. Chat.ReadWrite is a consent of its own
 * (an admin's, where people may not consent for themselves): a channel alone never waits for it */
export const scopesFor = (allow: Pick<Allow, "allowFrom">): string => (allow.allowFrom.length ? `${SCOPES} Chat.ReadWrite` : SCOPES);
const GRAPH = "https://graph.microsoft.com/v1.0";
const login = (tenant: string, path: string): string => `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/${path}`;

export interface Place { tenant: string; team: string; channel: string }

/** The place a channel's link names (Teams: the channel's "Get link to channel"), or null */
export function placeOf(link: string): Place | null {
  let u: URL;
  try { u = new URL(link.trim()); } catch { return null; }
  const m = /\/l\/channel\/([^/?]+)/.exec(u.pathname);
  const team = u.searchParams.get("groupId"), tenant = u.searchParams.get("tenantId");
  if (!m || !team || !tenant || !/teams\.(microsoft|cloud\.microsoft)/.test(u.hostname)) return null;
  return { tenant, team, channel: decodeURIComponent(m[1]!) };
}

async function form(f: Fetch, url: string, fields: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await f(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
  return (await r.json().catch(() => ({ error: `HTTP ${r.status}` }))) as Record<string, unknown>;
}
/** Microsoft's reason, its first line only (the rest is trace ids) */
const why = (j: Record<string, unknown>): string => String(j.error_description ?? j.error ?? "no answer").split(/\r?\n/)[0]!.slice(0, 200);

/** The login file: the refresh token, and whose it is */
export interface Login { refresh: string; upn?: string }

/**
 * The device code sign-in: say(link, code) once, for a person to open the link and sign in as the role's account (and do
 * its multi-factor step); settles with the tokens when they have, or rejects (refused, expired, stopped).
 */
export async function signIn(f: Fetch, tenant: string, clientId: string, say: (link: string, code: string) => void, o: { wait?: (ms: number) => Promise<void>; stop?: AbortSignal; now?: () => number; scope?: string } = {}): Promise<{ access: string; refresh: string }> {
  const wait = o.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))), now = o.now ?? Date.now;
  const d = await form(f, login(tenant, "devicecode"), { client_id: clientId, scope: o.scope ?? SCOPES });
  if (typeof d.device_code !== "string") throw new Error(`Microsoft refused the sign-in: ${why(d)}`);
  say(String(d.verification_uri), String(d.user_code));
  let every = (Number(d.interval) || 5) * 1000;
  const until = now() + (Number(d.expires_in) || 900) * 1000;
  while (now() < until) {
    await wait(every);
    if (o.stop?.aborted) throw new Error("sign-in stopped");
    const t = await form(f, login(tenant, "token"), { grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: clientId, device_code: d.device_code });
    if (typeof t.access_token === "string" && typeof t.refresh_token === "string") return { access: t.access_token, refresh: t.refresh_token };
    if (t.error === "slow_down") every += 5000;
    else if (t.error !== "authorization_pending") throw new Error(`the sign-in did not finish: ${why(t)}`);
  }
  throw new Error("the code expired before anyone signed in with it: run it again");
}

/**
 * The access token, refreshed from the login file five minutes before it runs out (the new refresh token written back).
 * lapsed: Microsoft refused the refresh token for good (revoked, expired, a new multi-factor step): only a new sign-in helps.
 * Refreshing that failed for now (no network) is not lapsed; the next call tries again.
 */
export class Tokens {
  lapsed = false;
  private access?: { token: string; until: number };
  private readonly f: Fetch; private readonly tenant: string; private readonly clientId: string; private readonly file: string; private readonly scope: string; private readonly now: () => number;
  constructor(f: Fetch, tenant: string, clientId: string, file: string, scope = SCOPES, now: () => number = Date.now) {
    this.f = f; this.tenant = tenant; this.clientId = clientId; this.file = file; this.scope = scope; this.now = now;
  }
  async get(): Promise<string | undefined> {
    if (this.access && this.access.until - 5 * 60_000 > this.now()) return this.access.token;
    let saved: Login;
    try { saved = JSON.parse(readFileSync(this.file, "utf8")) as Login; } catch { this.lapsed = true; return undefined; }
    let t: Record<string, unknown>;
    try { t = await form(this.f, login(this.tenant, "token"), { grant_type: "refresh_token", client_id: this.clientId, refresh_token: saved.refresh, scope: this.scope }); }
    catch { return undefined; }
    if (typeof t.access_token !== "string") {
      this.access = undefined;
      this.lapsed = t.error === "invalid_grant" || t.error === "interaction_required";
      return undefined;
    }
    this.lapsed = false;
    this.access = { token: t.access_token, until: this.now() + (Number(t.expires_in) || 3600) * 1000 };
    if (typeof t.refresh_token === "string" && t.refresh_token !== saved.refresh) writeFileSync(this.file, JSON.stringify({ ...saved, refresh: t.refresh_token }), { mode: 0o600 });
    return t.access_token;
  }
}

/** A Graph call that did not go through: auth (no token, 401), rate (429: after, in ms), else the status */
export class GraphError extends Error {
  readonly kind: "auth" | "rate" | "http"; readonly status: number; readonly after: number;
  constructor(kind: "auth" | "rate" | "http", status: number, after = 0) { super(`graph ${kind} ${status}`); this.kind = kind; this.status = status; this.after = after; }
}

export async function graph(f: Fetch, token: string | undefined, path: string, body?: unknown): Promise<Record<string, any>> {
  if (!token) throw new GraphError("auth", 401);
  const r = await f(`${GRAPH}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (r.status === 401) throw new GraphError("auth", 401);
  if (r.status === 429) throw new GraphError("rate", 429, (Number(r.headers.get("retry-after")) || 30) * 1000);
  if (r.status >= 300) throw new GraphError("http", r.status);
  return (await r.json().catch(() => ({}))) as Record<string, any>;
}

/** A channel message as Graph gives it, the parts read here */
export interface GMessage {
  id?: string; replyToId?: string | null; messageType?: string; deletedDateTime?: string | null; createdDateTime?: string;
  from?: { user?: { id?: string; displayName?: string; tenantId?: string } | null } | null;
  body?: { content?: string };
  mentions?: Array<{ id?: number; mentioned?: { user?: { id?: string } | null } | null }>;
  replies?: GMessage[];
}
/** A person's message: not a system event, not deleted */
const real = (m: GMessage): m is GMessage & { id: string } => !!m.id && m.messageType === "message" && !m.deletedDateTime && !!m.from?.user?.id;
/** A chat as Graph lists it, the parts read here */
export interface GChat { id?: string; chatType?: string; lastMessagePreview?: GMessage | null }

/** Plain text from a message's HTML; the role's own @mentions (their <at id> numbers in mine) taken out */
export function textOf(html: string, mine: readonly number[] = []): string {
  return html
    .replace(/<at id="(\d+)">[^<]*<\/at>/g, (all, id: string) => (mine.includes(Number(id)) ? "" : all))
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
const esc = (t: string): string => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** One line's Markdown marks as HTML: bold, italic, strikethrough, code, links (http and https); code and link targets kept as they are */
function inline(line: string): string {
  const marks = (t: string): string => esc(t)
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a: string | undefined, b: string | undefined) => `<b>${a ?? b}</b>`)
    .replace(/(^|[^\w*])\*(?!\s)(.+?)(?<!\s)\*(?!\w)/g, "$1<i>$2</i>")
    .replace(/(^|\W)_(?!\s)(.+?)(?<!\s)_(?!\w)/g, "$1<i>$2</i>")
    .replace(/~~(.+?)~~/g, "<s>$1</s>");
  return line.split(/(`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/).map((part, i) => {
    if (i % 2 === 0) return marks(part);
    if (part.startsWith("`")) return `<code>${esc(part.slice(1, -1))}</code>`;
    const link = /^\[([^\]]+)\]\((.+)\)$/.exec(part)!;
    return `<a href="${esc(link[2]!)}">${marks(link[1]!)}</a>`;
  }).join("");
}
/**
 * HH writes Markdown; Teams shows HTML. Code blocks, lists (-, *, •, 1.), headings (bold), quotes and the inline marks
 * become HTML, everything else is escaped, and each line break is kept
 */
export function htmlOf(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: Array<{ html: string; block: boolean }> = [];
  type List = { tag: "ul" | "ol"; items: string[] };
  let list = null as List | null;
  const flush = (): void => {
    if (list) out.push({ html: `<${list.tag}>${list.items.map((x) => `<li>${x}</li>`).join("")}</${list.tag}>`, block: true });
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i]!);
      out.push({ html: `<pre><code>${esc(code.join("\n"))}</code></pre>`, block: true });
      continue;
    }
    const item = /^\s*(?:([-*•])|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const tag = item[1] ? "ul" : "ol";
      if (list?.tag !== tag) { flush(); list = { tag, items: [] }; }
      list!.items.push(inline(item[2]!));
      continue;
    }
    flush();
    const head = /^#{1,6}\s+(.*)$/.exec(line), quote = /^>\s?(.*)$/.exec(line);
    out.push(quote ? { html: `<blockquote>${inline(quote[1]!)}</blockquote>`, block: true } : { html: head ? `<b>${inline(head[1]!)}</b>` : inline(line), block: false });
  }
  flush();
  // a line break between two lines of text; none next to a block (a list, code, a quote), which breaks lines itself
  return out.map((x, i) => (i && !x.block && !out[i - 1]!.block ? "<br>" : "") + x.html).join("");
}
/** An image to post: its bytes and type (image/png, image/jpeg, image/gif) */
export interface Image { data: Buffer; type: string }
/** A message's body to post: its Markdown as Teams HTML, and an image inside the message after it (Graph's hosted content) */
export const bodyOf = (text: string, image?: Image): Record<string, unknown> => {
  if (!image) return { body: { contentType: "html", content: htmlOf(text) } };
  const html = htmlOf(text);
  return {
    body: { contentType: "html", content: `${html}${html ? "<br>" : ""}<img src="../hostedContents/1/$value">` },
    hostedContents: [{ "@microsoft.graph.temporaryId": "1", contentBytes: image.data.toString("base64"), contentType: image.type }],
  };
};
/** The images inside a message (pasted or sent in Teams): their Graph addresses; pictures linked from elsewhere are not fetched */
export const imagesOf = (html: string): string[] =>
  [...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map((x) => x[1]!.replace(/&amp;/g, "&")).filter((u) => u.startsWith(`${GRAPH}/`));

export interface Allow { allowFrom: readonly string[]; groupAllowFrom: readonly string[] }
/** A channel message no one put to the role (no @mention, not in its thread): the gate decides on it, as on what the senses bring.
 * thread: the target to answer it in; where: the channel's name */
export interface Heard { id: string; thread: string; where: string; who: string; text: string; about?: string }
/** A channel the role is in: its team, its id, and the name it goes by (the channel's, then the team's in brackets) */
export interface Spot { team: string; channel: string; name: string }
/** Where the role is: its organization, and one team or one channel to keep to if set (unset: everywhere it is a member) */
export interface Where { tenant: string; team?: string; channel?: string }
/** How often the list of channels is asked again (a channel the role joins is watched from then on) */
const SPOTS_MS = 10 * 60_000;
const msgs = (p: { team: string; channel: string }): string => `/teams/${encodeURIComponent(p.team)}/channels/${encodeURIComponent(p.channel)}/messages`;
/** HH's target for a reply in a thread */
export const threadOf = (p: { team: string; channel: string }, root: string): string => `thread:${p.team}/${p.channel}/${root}`;
/** How old a message heard in passing may be and still be news: older ones are history (a restart, the channel switched) */
const HEARD_MS = 15 * 60_000;
/** A message for the role; images: the Graph addresses of the images in it, for the bridge to fetch */
export type Said = InboundMessage & { messageId: string; images?: string[] };
const withImages = (html: string): { images?: string[] } => { const i = imagesOf(html); return i.length ? { images: i } : {}; };

/** What a watch keeps between runs (its state file): when it first ran, the ids already handed on, the threads it is in */
interface Seen { from: string; seen: string[]; threads: string[] }

/**
 * The role's channels, watched: every poll reads each one's newest root posts with their replies (a call each) and hands on, oldest first,
 * each message that arrived since the watch first ran and was not handed on before, is not the role's own, and is either
 * an @mention of the role or a reply in a thread the role is in (it posted there, or was @mentioned there): those go to
 * the role (say); the channel's other messages, from the last fifteen minutes, are heard in passing (heard). Who may be
 * heard: groupAllowFrom (sign-in names, or "*"): a channel is a group. senderId is the sender's sign-in name (lower case).
 * With allowFrom set, the role's private (1:1) chats too: every message in them, from those on allowFrom ("*": anyone
 * in the role's own organization, not people from other organizations).
 */
export class Watch {
  private me?: string;
  private spots: Spot[] = [];
  private spotsAt = -Infinity;
  private readonly names = new Map<string, string>();
  /** A person's sign-in name → the private chat with them; a chat → its last message read */
  private readonly chats = new Map<string, string>();
  private readonly lastRead = new Map<string, string>();
  private readonly state: Seen;
  private readonly f: Fetch; private readonly tokens: Pick<Tokens, "get">; private readonly where: Where; private readonly allow: Allow;
  private readonly name: string; private readonly stateFile: string; private readonly now: () => number;
  constructor(f: Fetch, tokens: Pick<Tokens, "get">, where: Where, allow: Allow, name: string, stateFile: string, now: () => number = Date.now) {
    this.f = f; this.tokens = tokens; this.where = where; this.allow = allow; this.name = name; this.stateFile = stateFile; this.now = now;
    let s: Partial<Seen> = {};
    try { s = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<Seen>; } catch { /* first run */ }
    this.state = { from: s.from ?? new Date(now()).toISOString(), seen: s.seen ?? [], threads: s.threads ?? [] };
    if (!s.from) this.save();
  }
  private save(): void { writeFileSync(this.stateFile, JSON.stringify(this.state), { mode: 0o600 }); }
  private async call(path: string, body?: unknown): Promise<Record<string, any>> { return graph(this.f, await this.tokens.get(), path, body); }

  /** An image in a message, by its Graph address (imagesOf), with the role's login; null when Graph will not give it */
  async image(url: string): Promise<Image | null> {
    const r = await this.f(url, { headers: { authorization: `Bearer ${await this.tokens.get()}` } });
    return r.ok ? { data: Buffer.from(await r.arrayBuffer()), type: r.headers.get("content-type") ?? "image/png" } : null;
  }

  /** The role's own user id (asked once) */
  async self(): Promise<string> { return (this.me ??= String((await this.call("/me?$select=id")).id)); }
  /**
   * The channels watched: every channel of every team the account is a member of (of the private ones, those it is in),
   * or only the team or channel the own file keeps to; asked again every ten minutes
   */
  async places(): Promise<Spot[]> {
    if (this.now() - this.spotsAt < SPOTS_MS) return this.spots;
    const teams = ((await this.call("/me/joinedTeams?$select=id,displayName")).value ?? []) as Array<{ id: string; displayName?: string }>;
    const out: Spot[] = [];
    for (const t of teams.filter((t) => !this.where.team || t.id === this.where.team)) {
      const chs = ((await this.call(`/teams/${encodeURIComponent(t.id)}/channels?$select=id,displayName`)).value ?? []) as Array<{ id: string; displayName?: string }>;
      for (const c of chs.filter((c) => !this.where.channel || c.id === this.where.channel)) out.push({ team: t.id, channel: c.id, name: `${c.displayName ?? c.id} (${t.displayName ?? t.id})` });
    }
    this.spots = out;
    this.spotsAt = this.now();
    return out;
  }
  /** How many channels are watched (as of the last poll) */
  get watching(): number { return this.spots.length; }
  /** A sender's sign-in name, asked once per person; their id when Graph will not say */
  private async upn(id: string): Promise<string> {
    if (!this.names.has(id)) {
      try { this.names.set(id, String((await this.call(`/users/${encodeURIComponent(id)}?$select=userPrincipalName`)).userPrincipalName ?? id).toLowerCase()); }
      catch (e) { if (e instanceof GraphError && e.kind !== "http") throw e; this.names.set(id, id); }
    }
    return this.names.get(id)!;
  }
  /** Remember a thread the role is in ("<channel id>/<root id>"), so replies there are heard (the newest 200) */
  join(root: string): void {
    if (this.state.threads.includes(root)) return;
    this.state.threads = [...this.state.threads, root].slice(-200);
    this.save();
  }
  /** Mark a message handed on (the newest 2000) */
  taken(id: string): void {
    this.state.seen = [...this.state.seen, id].slice(-2000);
    this.save();
  }

  /** The messages to hand on now, oldest first: to the role, and heard in passing; take each with taken(id) once it is handed on */
  // ponytail: one call per channel reads its newest 25 threads; a reply in a thread older than those is not heard. Poll older joined threads' /replies if that matters.
  // ponytail: ids are Graph's message ids, unique within a channel (they are the creation time in ms): two channels' messages in the same millisecond would count as one. Key by channel too if that ever bites.
  async poll(): Promise<{ say: Said[]; heard: Heard[] }> {
    const me = await this.self();
    const out: Array<{ at: number; m: Said }> = [];
    const heard: Array<{ at: number; h: Heard }> = [];
    for (const p of await this.places()) await this.channel(me, p, out, heard);
    if (this.allow.allowFrom.length) await this.privately(me, out);
    const oldest = <T>(xs: Array<{ at: number } & T>): Array<{ at: number } & T> => xs.sort((a, b) => a.at - b.at);
    return { say: oldest(out).map((x) => x.m), heard: oldest(heard).map((x) => x.h) };
  }

  /** One channel's newest threads: what is put to the role into out, the rest into heard */
  private async channel(me: string, p: Spot, out: Array<{ at: number; m: Said }>, heard: Array<{ at: number; h: Heard }>): Promise<void> {
    const roots = ((await this.call(`${msgs(p)}?$top=25&$expand=replies`)).value ?? []) as GMessage[];
    const mine = (m: GMessage): number[] => (m.mentions ?? []).filter((x) => x.mentioned?.user?.id === me).map((x) => x.id ?? -1);
    for (const root of roots.filter(real)) {
      const thread = [root, ...(root.replies ?? []).filter(real)];
      const key = `${p.channel}/${root.id}`, target = threadOf(p, root.id);
      if (thread.some((m) => m.from?.user?.id === me || mine(m).length)) this.join(key);
      const rootText = textOf(root.body?.content ?? "", mine(root));
      for (const m of thread) {
        const at = Date.parse(m.createdDateTime ?? "") || 0;
        if (at <= Date.parse(this.state.from) || this.state.seen.includes(m.id!) || m.from!.user!.id === me) continue;
        const sender = await this.upn(m.from!.user!.id!);
        if (!this.allow.groupAllowFrom.some((a) => a === "*" || a.toLowerCase() === sender || a === m.from!.user!.id)) { this.taken(m.id!); continue; }
        if (!mine(m).length && !(m !== root && this.state.threads.includes(key))) {
          if (at < this.now() - HEARD_MS) this.taken(m.id!);
          else heard.push({ at, h: { id: m.id!, thread: target, where: p.name, who: m.from!.user!.displayName || sender, text: textOf(m.body?.content ?? ""), ...(m !== root && rootText ? { about: rootText.slice(0, 80) } : {}) } });
          continue;
        }
        out.push({ at, m: {
          channel: this.name, text: textOf(m.body?.content ?? "", mine(m)), senderId: sender, messageId: m.id!, isGroup: true, ...withImages(m.body?.content ?? ""),
          conversationId: target, ...(m !== root && rootText ? { replyToBody: rootText.slice(0, 500) } : {}),
        } });
      }
    }
  }

  /** The private chats with a new last message (the newest 20 chats): their messages to hand on, into out */
  private async privately(me: string, out: Array<{ at: number; m: Said }>): Promise<void> {
    const chats = ((await this.call("/me/chats?$expand=lastMessagePreview&$orderby=lastMessagePreview/createdDateTime%20desc&$top=20")).value ?? []) as GChat[];
    for (const c of chats) {
      const last = c.lastMessagePreview;
      if (c.chatType !== "oneOnOne" || !c.id || !last?.id || this.lastRead.get(c.id) === last.id || !(Date.parse(last.createdDateTime ?? "") > Date.parse(this.state.from))) continue;
      const msgs = ((await this.call(`/chats/${encodeURIComponent(c.id)}/messages?$top=20`)).value ?? []) as GMessage[];
      for (const m of msgs.filter(real)) {
        const at = Date.parse(m.createdDateTime ?? "") || 0, user = m.from!.user!;
        if (at <= Date.parse(this.state.from) || this.state.seen.includes(m.id) || user.id === me) continue;
        const sender = await this.upn(user.id!);
        this.chats.set(sender, c.id);
        if (!this.allow.allowFrom.some((a) => (a === "*" ? user.tenantId === this.where.tenant : a.toLowerCase() === sender || a === user.id))) { this.taken(m.id); continue; }
        out.push({ at, m: { channel: this.name, text: textOf(m.body?.content ?? ""), senderId: sender, messageId: m.id, isGroup: false, ...withImages(m.body?.content ?? "") } });
      }
      this.lastRead.set(c.id, last.id);
    }
  }

  /**
   * Post: target "thread:<team>/<channel>/<root id>" replies there, "channel:<name or id>" starts a new thread in that
   * channel (the role is in the thread from then on), a sign-in name writes in the private chat with that person (Graph
   * gives the chat there is, or starts one). Anything else, or a channel name that is not one of its channels or is
   * more than one: null
   */
  async post(target: string, text: string, image?: Image): Promise<string | null> {
    const t = target.trim();
    if (/^[^@\s'"/:]+@[^@\s'"/:]+\.[^@\s'"/:]+$/.test(t)) {   // a sign-in name; never a thread (a channel id has an @ too)
      const who = t.toLowerCase(), me = await this.self();
      const member = (u: string) => ({ "@odata.type": "#microsoft.graph.aadUserConversationMember", roles: ["owner"], "user@odata.bind": `${GRAPH}/users('${u}')` });
      const chat = this.chats.get(who) ?? String((await this.call("/chats", { chatType: "oneOnOne", members: [member(me), member(who)] })).id);
      this.chats.set(who, chat);
      return String((await this.call(`/chats/${encodeURIComponent(chat)}/messages`, bodyOf(text, image))).id);
    }
    const th = /^thread:([^/]+)\/([^/]+)\/(.+)$/.exec(t);
    if (th) {
      const r = await this.call(`${msgs({ team: th[1]!, channel: th[2]! })}/${encodeURIComponent(th[3]!)}/replies`, bodyOf(text, image));
      this.join(`${th[2]}/${th[3]}`);
      return String(r.id);
    }
    // a new post: in the one channel watched with that id or name ("Builders", or "General (Senatra)" where names repeat)
    const want = /^channel:(.+)$/.exec(t)?.[1]?.trim().toLowerCase();
    const hits = want ? (await this.places()).filter((p) => [p.channel.toLowerCase(), p.name.toLowerCase(), p.name.toLowerCase().replace(/ \(.*\)$/, "")].includes(want)) : [];
    if (hits.length !== 1) return null;
    const r = await this.call(msgs(hits[0]!), bodyOf(text, image));
    this.join(`${hits[0]!.channel}/${r.id}`);
    return String(r.id);
  }
}

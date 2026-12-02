// The Teams bridge against a fake Graph: the channel's link, what a poll hands on (and what it never does), posting,
// a lapsed sign-in, hh channels add teams and link teams, and the channel's self-check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { htmlOf, placeOf, signIn, textOf, Tokens, Watch, type Fetch, type GChat, type GMessage } from "../bridge/teams/graph.ts";
import { imageAt, senseOf, teams } from "../bridge/teams/main.ts";
import { addChannel, bridgeFile, BRIDGE_APPS, channelCheck, linkTeams } from "../src/channels/setup.ts";
import { fromPack, G, T } from "../src/lang/index.ts";
import { testConfig } from "./helpers.ts";
import { tmpDir } from "./tmp.ts";

const EN = fromPack("en", (p) => p.brain.modules.channel);
const LINK = "https://teams.microsoft.com/l/channel/19%3Aabc123%40thread.tacv2/agents?groupId=team-1&tenantId=tenant-1";
const ME = "frank-id", ALICE = "alice-id", BOB = "bob-id";
const UPN: Record<string, string> = { [ME]: "frank@example.com", [ALICE]: "Alice@Example.com", [BOB]: "bob@example.com" };

/** A fake Graph and login: answers by path, records every call */
function fake(o: { roots?: (channel: string) => GMessage[]; token?: () => Record<string, unknown>; chats?: () => GChat[]; chat?: (id: string) => GMessage[];
  teams?: () => Array<{ id: string; displayName: string }>; channels?: (team: string) => Array<{ id: string; displayName: string }> } = {}) {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const f: Fetch = async (input, init) => {
    const url = String(input), method = init?.method ?? "GET", body = init?.body === undefined ? "" : String(init.body);
    calls.push({ url, method, body });
    const path = url.replace("https://graph.microsoft.com/v1.0", "");
    if (path.endsWith("/$value")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
    if (url.endsWith("/oauth2/v2.0/token")) return json(o.token ? o.token() : { access_token: "at", refresh_token: "rt2", expires_in: 3600 });
    if (url.endsWith("/oauth2/v2.0/devicecode")) return json({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", interval: 1, expires_in: 900 });
    if (path.startsWith("/me/chats?")) return json({ value: o.chats ? o.chats() : [] });
    const chat = /^\/chats\/([^/]+)\/messages\?/.exec(path);
    if (chat) return json({ value: o.chat ? o.chat(decodeURIComponent(chat[1]!)) : [] });
    if (path.startsWith("/me/joinedTeams?")) return json({ value: o.teams ? o.teams() : [{ id: "team-1", displayName: "Team One" }] });
    const team = /^\/teams\/([^/]+)\/channels\?/.exec(path);
    if (team) return json({ value: o.channels ? o.channels(decodeURIComponent(team[1]!)) : [{ id: CH, displayName: "agents" }] });
    if (path.startsWith("/me")) return json({ id: ME, userPrincipalName: UPN[ME] });
    const user = /^\/users\/([^?]+)/.exec(path);
    if (user) return json({ userPrincipalName: UPN[decodeURIComponent(user[1]!)] });
    if (method === "POST") return json({ id: `posted-${calls.length}` }, 201);
    const channel = /\/channels\/([^/]+)\/messages\?/.exec(path);
    if (channel) return json({ value: o.roots ? o.roots(decodeURIComponent(channel[1]!)) : [] });
    return json({}, 404);
  };
  return { f, calls };
}
const msg = (id: string, from: string, html: string, at: string, more: Partial<GMessage> = {}): GMessage =>
  ({ id, messageType: "message", from: { user: { id: from, displayName: from } }, body: { content: html }, createdDateTime: at, ...more });
const atMe = (n = 0) => ({ mentions: [{ id: n, mentioned: { user: { id: ME } } }] });

function setup() {
  const dir = tmpDir("hh-teams-");
  const login = join(dir, "teams.auth");
  writeFileSync(login, JSON.stringify({ refresh: "rt" }), { mode: 0o600 });
  return { dir, login, seen: join(dir, "teams.seen.json") };
}
const CH = "19:abc123@thread.tacv2";
const place = { tenant: "tenant-1", team: "team-1", channel: CH };
/** The role's organization, nothing to keep to: every channel it is in */
const where = { tenant: "tenant-1" };
/** A thread in the agents channel, as HH's target */
const T1 = `thread:team-1/${CH}/`;
const START = Date.parse("2026-12-02T00:00:00Z");

test("a Teams channel's link names its tenant, team and channel; anything else is not one", () => {
  assert.deepEqual(placeOf(LINK), place);
  assert.equal(placeOf("https://teams.microsoft.com/l/channel/19%3Aabc/x"), null, "no groupId and tenantId");
  assert.equal(placeOf("https://evil.example.com/l/channel/19%3Aabc/x?groupId=a&tenantId=b"), null);
  assert.equal(placeOf("not a link"), null);
});

test("a message's text: its HTML made plain, the role's own @mention taken out, others' kept", () => {
  assert.equal(textOf('<p><at id="0">Frank</at> can you check <b>this</b> &amp; <at id="1">Bob</at>?</p><p>thanks</p>', [0]), "can you check this & Bob?\nthanks");
});

test("what the role writes (Markdown) is posted as Teams HTML: bold, lists, code, links; the rest escaped, as it was", () => {
  const post = "Hi all, I'm **Frank**.\n**What I can do**\n• Everyday work: `npm test`, snake_case\n• See [the docs](https://x.example/a_b?q=1&r=2)\n\n**How to use me**\n1. @Frank\n2. reply";
  assert.equal(htmlOf(post), "Hi all, I'm <b>Frank</b>.<br><b>What I can do</b><ul><li>Everyday work: <code>npm test</code>, snake_case</li>"
    + '<li>See <a href="https://x.example/a_b?q=1&amp;r=2">the docs</a></li></ul><br><b>How to use me</b><ol><li>@Frank</li><li>reply</li></ol>');
  assert.equal(htmlOf("```\nif (a < b) *x*\n```\n2*3*4 and *this* ~~not~~\n> quoted\n# Head"),
    "<pre><code>if (a &lt; b) *x*</code></pre>2*3*4 and <i>this</i> <s>not</s><blockquote>quoted</blockquote><b>Head</b>");
});

test("a poll hands the role @mentions of it and replies in its threads, and hears the rest in passing; from people allowed, once, never history or its own", async () => {
  const { login, seen } = setup();
  let roots: GMessage[] = [msg("old", ALICE, '<at id="0">Frank</at> before it started', "2026-12-01T23:00:00Z", atMe())];
  const { f } = fake({ roots: () => roots });
  const allow = { allowFrom: [], groupAllowFrom: ["alice@example.com", "bob@example.com"] };
  const w = new Watch(f, new Tokens(f, "tenant-1", "app", login), where, allow, "teams", seen, () => START);
  assert.deepEqual(await w.poll(), { say: [], heard: [] }, "what was there before the watch first ran is not handed on");

  roots = [
    msg("r1", ALICE, '<at id="0">Frank</at> what is on today?', "2026-12-02T01:00:00Z", { ...atMe(), replies: [
      msg("r1-a", BOB, "and tomorrow?", "2026-12-02T01:02:00Z"),
      msg("r1-b", ME, "Checking.", "2026-12-02T01:01:00Z"),
    ] }),
    msg("r2", BOB, "lunch anyone?", "2026-12-02T01:05:00Z", { replies: [msg("r2-a", ALICE, "me", "2026-12-02T01:06:00Z")] }),
    msg("r3", "carol-id", '<at id="0">Frank</at> hi', "2026-12-02T01:07:00Z", atMe()),
    msg("sys", ALICE, "joined", "2026-12-02T01:08:00Z", { messageType: "systemEventMessage", ...atMe() }),
  ];
  const got = await w.poll();
  assert.deepEqual(got.say.map((m) => m.messageId), ["r1", "r1-a"], "r2 is not the role's thread; carol is not allowed; system events are not messages; its own reply is not");
  assert.deepEqual(got.say[0], { channel: "teams", text: "what is on today?", senderId: "alice@example.com", messageId: "r1", isGroup: true, conversationId: `${T1}r1` });
  assert.equal(got.say[1]!.replyToBody, "what is on today?", "a reply carries what its thread opened with");
  assert.deepEqual(got.heard, [
    { id: "r2", thread: `${T1}r2`, where: "agents (Team One)", who: BOB, text: "lunch anyone?" },
    { id: "r2-a", thread: `${T1}r2`, where: "agents (Team One)", who: ALICE, text: "me", about: "lunch anyone?" },
  ], "the rest of the channel is heard in passing, a reply with what it answers");
  for (const m of got.say) w.taken(m.messageId);
  for (const h of got.heard) w.taken(h.id);
  assert.deepEqual(await w.poll(), { say: [], heard: [] }, "handed on once");

  const again = new Watch(f, new Tokens(f, "tenant-1", "app", login), where, allow, "teams", seen, () => START + 1e9);
  assert.deepEqual(await again.poll(), { say: [], heard: [] }, "what was handed on, and when it first ran, outlive a restart");
});

test("a reply in a thread the role was @mentioned in partway is heard from then on", async () => {
  const { login, seen } = setup();
  const roots = [msg("r1", BOB, "a question for the team", "2026-12-02T01:00:00Z", { replies: [
    msg("r1-a", ALICE, '<at id="3">Frank</at> do you know?', "2026-12-02T01:01:00Z", atMe(3)),
    msg("r1-b", BOB, "it is in the notes", "2026-12-02T01:02:00Z"),
  ] })];
  const { f } = fake({ roots: () => roots });
  const w = new Watch(f, new Tokens(f, "t", "app", login), where, { allowFrom: [], groupAllowFrom: ["*"] }, "teams", seen, () => START);
  const got = await w.poll();
  assert.deepEqual(got.say.map((m) => [m.messageId, m.text]), [["r1-a", "do you know?"], ["r1-b", "it is in the notes"]]);
  assert.deepEqual(got.heard.map((h) => h.id), ["r1"], "what came before the @mention was only heard in passing");
});

test("every channel of every team it is in, each answered in its own threads; one joined later is watched within ten minutes; the own file can keep to one", async () => {
  const { login, seen } = setup();
  const B = "19:builders@thread.tacv2";
  let teamsIn = [{ id: "team-1", displayName: "Team One" }];
  const chans: Record<string, Array<{ id: string; displayName: string }>> = { "team-1": [{ id: CH, displayName: "agents" }], "team-2": [{ id: B, displayName: "Builders" }] };
  const roots: Record<string, GMessage[]> = {
    [CH]: [msg("a1", ALICE, '<at id="0">Frank</at> here', "2026-12-02T01:00:00Z", atMe())],
    [B]: [msg("b1", BOB, '<at id="0">Frank</at> and here', "2026-12-02T01:01:00Z", atMe()), msg("b2", ALICE, "just chatting", "2026-12-02T01:02:00Z")],
  };
  const { f } = fake({ teams: () => teamsIn, channels: (t) => chans[t] ?? [], roots: (c) => roots[c] ?? [] });
  let now = START;
  const w = new Watch(f, new Tokens(f, "tenant-1", "app", login), where, { allowFrom: [], groupAllowFrom: ["*"] }, "teams", seen, () => now);
  assert.deepEqual((await w.poll()).say.map((m) => m.messageId), ["a1"]);
  teamsIn = [...teamsIn, { id: "team-2", displayName: "Team Two" }];
  now += 9 * 60_000;
  assert.deepEqual((await w.poll()).say.map((m) => m.messageId), ["a1"], "the list of channels is not asked again yet");
  now += 2 * 60_000;
  const got = await w.poll();
  assert.deepEqual(got.say.map((m) => [m.messageId, m.conversationId]), [["a1", `${T1}a1`], ["b1", `thread:team-2/${B}/b1`]], "a team joined since: watched, answered in its own thread");
  assert.deepEqual(got.heard.map((h) => [h.id, h.where, h.thread]), [["b2", "Builders (Team Two)", `thread:team-2/${B}/b2`]]);
  assert.equal(w.watching, 2);

  const one = new Watch(f, new Tokens(f, "tenant-1", "app", login), { ...where, channel: B }, { allowFrom: [], groupAllowFrom: ["*"] }, "teams", setup().seen, () => START);
  assert.deepEqual((await one.poll()).say.map((m) => m.messageId), ["b1"], "kept to one channel");
});

test("heard in passing: the last fifteen minutes, to hhd's gate as sense events, taken once hhd has them and offered again when it has not", async () => {
  const { login, seen } = setup();
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  writeFileSync(seen, JSON.stringify({ from: ago(60), seen: [], threads: [] }));
  const roots = [msg("r1", BOB, "lunch anyone?", ago(2), { replies: [msg("r1-a", ALICE, "me<br>too", ago(1))] }), msg("r0", BOB, "a while ago", ago(30))];
  const { f } = fake({ roots: () => roots });
  const got: Array<Array<Record<string, unknown>>> = [];
  let down = true, roundDone = () => {}, goOn = () => {};
  const round = () => new Promise<void>((r) => { roundDone = r; });
  let done = round();
  const ch = teams("teams", { ...where, clientId: "app", auth: login, allowFrom: [], groupAllowFrom: ["*"] }, seen, { info() {}, warn() {} }, {
    fetch: f,
    sense: async (events) => { got.push(events); if (down) throw new Error("hhd is not up"); },
    wait: () => { roundDone(); return new Promise<void>((r) => { goOn = r; }); },
  });
  await ch.start(() => assert.fail("nothing here is put to the role"));
  await done;
  assert.deepEqual(got[0]!.map((e) => e.id), ["r1", "r1-a"], "half an hour old is history: not news to the gate");
  assert.deepEqual(got[0]![1], {
    src: "teams", id: "r1-a", conv: "agents (Team One)", sender: ALICE, isGroup: true, mentionsMe: false,
    text: G.teams.heardReply(ALICE, "agents (Team One)", "lunch anyone?", "me / too"), do: G.teams.answer("teams", `${T1}r1`),
  });
  const taken = () => (JSON.parse(readFileSync(seen, "utf8")) as { seen: string[] }).seen;
  assert.deepEqual(taken(), ["r0"], "hhd did not take them: not taken");
  down = false;
  done = round();
  goOn();
  await done;
  assert.deepEqual(got[1]!.map((e) => e.id), ["r1", "r1-a"], "offered again");
  assert.deepEqual(taken(), ["r0", "r1", "r1-a"]);
  await ch.stop();
  goOn();
  const long = senseOf("teams", { id: "x", thread: `${T1}x`, where: "agents (Team One)", who: "Bob", text: "y".repeat(400) });
  assert.equal(long.body, "y".repeat(400), "a long message: the line cut, the whole in the body");
});

test("posting: a reply goes to its thread and a new post to the channel named, escaped; anything else is not a Teams target", async () => {
  const { login, seen } = setup();
  const { f, calls } = fake();
  const ch = teams("teams", { ...where, clientId: "app", auth: login, allowFrom: [], groupAllowFrom: ["*"] }, seen, { info() {}, warn() {} }, { fetch: f });
  const r = await ch.send({ channel: "teams", target: `${T1}r1`, text: "a < b\nok" });
  assert.equal(r.ok, true);
  const post = calls.find((c) => c.method === "POST" && c.url.includes("/replies"))!;
  assert.match(post.url, /\/teams\/team-1\/channels\/19%3Aabc123%40thread\.tacv2\/messages\/r1\/replies$/);
  assert.deepEqual(JSON.parse(post.body), { body: { contentType: "html", content: "a &lt; b<br>ok" } });
  assert.equal((await ch.send({ channel: "teams", target: "channel:Agents", text: "hello" })).ok, true);
  assert.match(calls.filter((c) => c.method === "POST").at(-1)!.url, /\/teams\/team-1\/channels\/19%3Aabc123%40thread\.tacv2\/messages$/);
  assert.equal((await ch.send({ channel: "teams", target: "channel:nowhere", text: "hello" })).ok, false, "not one of its channels");
  assert.equal((await ch.send({ channel: "teams", target: "thread:r1", text: "hello" })).ok, false, "a thread without its channel");
  assert.doesNotMatch(calls.find((c) => c.url.endsWith("/token"))!.body, /Chat\.ReadWrite/, "with no private chats it never asks for them");
  assert.equal((await ch.send({ channel: "teams", target: "alice", text: "hi" })).ok, false);
});

test("images: one sent goes inside the message (hosted content) with its text; a file that is not an image is refused; one someone sends is saved and its path is in the text", async () => {
  const { dir, login, seen } = setup();
  writeFileSync(seen, JSON.stringify({ from: "2026-12-01T00:00:00Z", seen: [], threads: [] }));
  const pic = join(dir, "sheet.JPG");
  writeFileSync(pic, Buffer.from([255, 216, 255]));
  const src = `https://graph.microsoft.com/v1.0/chats/c-alice/messages/a1/hostedContents/aWQ9/$value`;
  const inChat = [msg("a1", ALICE, `<p>look</p><p><img src="${src}" alt="image"><img src="https://example.com/x.png"></p>`, "2026-12-02T01:00:00Z", { from: { user: { id: ALICE, tenantId: "tenant-1" } } })];
  const { f, calls } = fake({ chats: () => [{ id: "c-alice", chatType: "oneOnOne", lastMessagePreview: inChat[0]! }], chat: () => inChat });
  const media = join(dir, "media");
  mkdirSync(media);
  const said: Array<{ text: string }> = [];
  let roundDone = () => {};
  const done = new Promise<void>((r) => { roundDone = r; });
  const ch = teams("teams", { ...where, clientId: "app", auth: login, allowFrom: ["*"], groupAllowFrom: ["*"] }, seen, { info() {}, warn() {} },
    { fetch: f, media, wait: () => { roundDone(); return new Promise<void>(() => {}); } });

  assert.equal((await ch.send({ channel: "teams", target: `${T1}r1`, text: "the **stills**", media: pic })).ok, true);
  assert.deepEqual(JSON.parse(calls.filter((c) => c.method === "POST").at(-1)!.body), {
    body: { contentType: "html", content: `the <b>stills</b><br><img src="../hostedContents/1/$value">` },
    hostedContents: [{ "@microsoft.graph.temporaryId": "1", contentBytes: Buffer.from([255, 216, 255]).toString("base64"), contentType: "image/jpeg" }],
  });
  const n = calls.length;
  const pdf = await ch.send({ channel: "teams", target: `${T1}r1`, text: "x", media: join(dir, "a.pdf") });
  assert.equal(pdf.ok, false);
  assert.match(pdf.out, /png, jpg, gif/);
  assert.equal(calls.length, n, "nothing posted");
  if (process.platform === "darwin") {   // a picture too big for a message goes made smaller, as a JPEG (macOS's sips)
    const big = join(dir, "big.png");
    execFileSync("/usr/bin/sips", ["-s", "format", "png", "-z", "1500", "1500", "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericDocumentIcon.icns", "--out", big], { stdio: "ignore" });
    writeFileSync(big, Buffer.concat([readFileSync(big), Buffer.alloc(3 * 1024 * 1024)]));   // padding after the PNG's end: sips still reads it
    const got = imageAt(big);
    assert.ok(typeof got !== "string" && got.type === "image/jpeg" && got.data.length < 2 * 1024 * 1024, String(typeof got === "string" ? got : got.data.length));
  }

  await ch.start((m) => said.push(m));
  await done;
  await ch.stop();
  const file = join(media, "a1-0.png");
  assert.deepEqual([...readFileSync(file)], [137, 80, 78, 71], "the image saved, by Graph's own address with the role's login");
  assert.equal(said[0]!.text, `look\n${T.deliver.attachmentLine(file)}`, "only Graph's own images are fetched");
  assert.ok(!calls.some((c) => c.url.startsWith("https://example.com")));
});

test("private chats, with allowFrom: every new message from people allowed (\"*\": the role's own organization), once; answered in that chat", async () => {
  const { login, seen } = setup();
  const OUT = "mallory-id";
  const dm = (id: string, from: string, text: string, at: string, tenant = "tenant-1") => msg(id, from, text, at, { from: { user: { id: from, tenantId: tenant } } });
  let chats: GChat[] = [{ id: "c-old", chatType: "oneOnOne", lastMessagePreview: dm("o1", ALICE, "before", "2026-12-01T23:00:00Z") }];
  const inChat: Record<string, GMessage[]> = {
    "c-alice": [dm("a2", ALICE, "<p>and one more</p>", "2026-12-02T01:01:00Z"), dm("a1", ALICE, "hi Frank", "2026-12-02T01:00:00Z"), dm("a0", ME, "earlier reply", "2026-12-02T01:00:30Z")],
    "c-out": [dm("x1", OUT, "let me in", "2026-12-02T01:02:00Z", "other-tenant")],
    "c-group": [dm("g1", BOB, "group chat", "2026-12-02T01:03:00Z")],
  };
  const { f, calls } = fake({ chats: () => chats, chat: (id) => inChat[id] ?? [] });
  const w = new Watch(f, new Tokens(f, "tenant-1", "app", login), where, { allowFrom: ["*"], groupAllowFrom: ["*"] }, "teams", seen, () => START);
  assert.deepEqual(await w.poll(), { say: [], heard: [] }, "a chat whose last message came before the watch is not read");
  assert.ok(!calls.some((c) => c.url.includes("/chats/c-old/")));

  chats = [
    { id: "c-alice", chatType: "oneOnOne", lastMessagePreview: inChat["c-alice"]![0]! },
    { id: "c-out", chatType: "oneOnOne", lastMessagePreview: inChat["c-out"]![0]! },
    { id: "c-group", chatType: "group", lastMessagePreview: inChat["c-group"]![0]! },
  ];
  const got = (await w.poll()).say;
  assert.deepEqual(got.map((m) => m.messageId), ["a1", "a2"], "its own message is not handed on; someone from another organization is not heard; group chats are not read");
  assert.deepEqual(got[1], { channel: "teams", text: "and one more", senderId: "alice@example.com", messageId: "a2", isGroup: false });
  for (const m of got) w.taken(m.messageId);
  const reads = calls.length;
  assert.deepEqual(await w.poll(), { say: [], heard: [] }, "handed on once");
  assert.ok(!calls.slice(reads).some((c) => c.url.includes("/chats/c-alice/")), "a chat with no new last message is not read again");

  // answering: in the chat the person wrote from; to someone not heard from yet, Graph gives (or starts) the chat first
  const ch = teams("teams", { ...where, clientId: "app", auth: login, allowFrom: ["*"], groupAllowFrom: ["*"] }, seen, { info() {}, warn() {} }, { fetch: f });
  assert.equal((await ch.send({ channel: "teams", target: "Bob@Example.com", text: "hello" })).ok, true);
  assert.match(calls.filter((c) => c.url.endsWith("/token")).at(-1)!.body, /Chat\.ReadWrite/, "with private chats on, the bridge asks for them");
  const made = calls.find((c) => c.method === "POST" && c.url.endsWith("/chats"))!;
  assert.deepEqual(JSON.parse(made.body).members.map((m: Record<string, string>) => m["user@odata.bind"]), ["https://graph.microsoft.com/v1.0/users('frank-id')", "https://graph.microsoft.com/v1.0/users('bob@example.com')"]);
  assert.match(calls.at(-1)!.url, /\/chats\/posted-\d+\/messages$/);
  const n = calls.length;
  await w.post("alice@example.com", "hi");
  assert.deepEqual(calls.slice(n).map((c) => c.url.replace("https://graph.microsoft.com/v1.0", "")), ["/chats/c-alice/messages"], "a chat it has read is answered without asking for it");
});

test("a refresh Microsoft refuses for good is a lapsed sign-in, and the bridge says it is down; for now, it is not", async () => {
  const { login } = setup();
  let answer: Record<string, unknown> = { error: "invalid_grant" };
  const { f } = fake({ token: () => answer });
  const t = new Tokens(f, "t", "app", login);
  assert.equal(await t.get(), undefined);
  assert.equal(t.lapsed, true);
  answer = { access_token: "at", refresh_token: "rt-new", expires_in: 3600 };
  assert.equal(await t.get(), "at");
  assert.equal(t.lapsed, false);
  assert.equal(JSON.parse(readFileSync(login, "utf8")).refresh, "rt-new", "the new refresh token is kept");
  assert.equal(statSync(login).mode & 0o777, 0o600);

  // the bridge: a poll that cannot sign in leaves it not connected, and down while the sign-in has lapsed
  answer = { error: "invalid_grant" };
  const gone = setup();
  writeFileSync(gone.login, JSON.stringify({ refresh: "rt" }), { mode: 0o600 });
  const lapsed = fake({ token: () => answer });
  let paused: (ms: number) => void = () => {};
  const pausedFor = new Promise<number>((r) => { paused = r; });
  const ch = teams("teams", { ...where, clientId: "app", auth: gone.login, allowFrom: [], groupAllowFrom: ["*"] }, gone.seen, { info() {}, warn() {} },
    { fetch: lapsed.f, wait: (ms) => { paused(ms); return new Promise(() => {}); } });
  await ch.start(() => assert.fail("nothing to hand on"));
  assert.equal(await pausedFor, 60_000, "it waits a minute before trying again");
  assert.equal(ch.connected, false);
  assert.equal(ch.down, "signed out");
});

test("the device code sign-in: the code said once, pending answers waited out, a refusal is an error", async () => {
  let n = 0;
  const { f } = fake({ token: () => (++n < 3 ? { error: "authorization_pending" } : { access_token: "at", refresh_token: "rt" }) });
  const said: string[] = [];
  const t = await signIn(f, "t", "app", (link, code) => said.push(`${link} ${code}`), { wait: async () => {} });
  assert.deepEqual(t, { access: "at", refresh: "rt" });
  assert.deepEqual(said, ["https://microsoft.com/devicelogin ABCD-EFGH"]);
  const refused = fake({ token: () => ({ error: "access_denied", error_description: "AADSTS70000: denied.\r\nTrace ID: x" }) });
  await assert.rejects(signIn(refused.f, "t", "app", () => {}, { wait: async () => {} }), /AADSTS70000: denied\.$/);
});

test("hh channels add teams: the organization from the link, names in lower case, --group-allow needed; link signs in and names its teams", async () => {
  const dir = tmpDir("hh-teams-add-");
  const cfg = testConfig({ stateDir: join(dir, "state"), workspace: join(dir, "ws"), channels: {} });
  mkdirSync(join(cfg.workspace, "memory", "people"), { recursive: true });
  writeFileSync(join(cfg.workspace, "memory", "people", "registry.json"), JSON.stringify({ gavin: { name: "Gavin", privacy: "owner" } }));
  const configFile = join(dir, "instance.json");
  writeFileSync(configFile, "{}");
  const app = BRIDGE_APPS.teams!;
  assert.throws(() => addChannel(cfg, configFile, app, { allow: [], groupAllow: [], link: LINK, clientId: "app" }), /--group-allow/);
  assert.throws(() => addChannel(cfg, configFile, app, { allow: [], groupAllow: ["a@b.co"], clientId: "app" }), /--link/);
  assert.throws(() => addChannel(cfg, configFile, app, { allow: [], groupAllow: ["not an email"], link: LINK, clientId: "app" }), /sign-in name/);
  const r = addChannel(cfg, configFile, app, { allow: [], groupAllow: ["Alice@Example.com"], ownerId: "Gavin@Example.com", link: LINK, clientId: "app" }, () => "b");
  const own = JSON.parse(readFileSync(bridgeFile(cfg.stateDir, "teams"), "utf8"));
  assert.deepEqual(own, { ...where, clientId: "app", auth: join(cfg.stateDir, "channels", "teams.auth"), allowFrom: [], groupAllowFrom: ["alice@example.com"] });
  assert.match(r.todo.join("\n"), /hh channels link teams/);
  assert.match(r.todo.join("\n"), /hh people approve gavin/, "the owner's new sender id counts only once approved");
  assert.deepEqual(JSON.parse(readFileSync(join(cfg.workspace, "memory", "people", "registry.json"), "utf8")).gavin.senders, ["gavin@example.com"]);

  const before = await channelCheck({ ...cfg, channels: { teams: { via: "bridge" } } }, "teams", app, { status: async () => null, ownerIds: () => ({ teams: ["gavin@example.com"] }) }, EN);
  assert.ok(before.some((i) => i.text === EN.teamsUnlinked("teams")), "not signed in is what it says first");

  const { f } = fake();
  const said: string[] = [];
  const done = await linkTeams(cfg.stateDir, "teams", { fetch: f, wait: async () => {}, onCode: (_l, code) => said.push(code) });
  assert.deepEqual(done, { upn: "frank@example.com", teams: ["Team One"], auth: own.auth });
  assert.deepEqual(said, ["ABCD-EFGH"]);
  assert.ok(existsSync(own.auth) && (statSync(own.auth).mode & 0o777) === 0o600);
  const after = await channelCheck({ ...cfg, channels: { teams: { via: "bridge" } } }, "teams", app,
    { status: async () => ({ connected: true, since: "", inbox: 0, direct: 0, waiting: 0, ownerIn: [], lastOut: null }), ownerIds: () => ({ teams: ["gavin@example.com"] }) }, EN);
  assert.deepEqual(after.map((i) => i.status), ["ok"]);
});

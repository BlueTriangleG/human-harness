"use strict";
// Settings → environment, channels (routes/channels.ts over src/channels/manage.ts). Under a channel's row: how it is,
// who may write to it (each by its last four; all of them when the owner asks), restarting its bridge, disconnecting it;
// WhatsApp not linked yet, pairing by code. Under "Manage channels": connecting one (WhatsApp, QQ), and deleting the logins
// earlier disconnects left. The pairing code is shown once, from the answer to the write that asked for it; a secret is
// only ever typed. Every change: the role restarts once, when calm.
import { T } from "./i18n.js";
import { el } from "./core.js";

const write = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-hh-console": "1" }, body: JSON.stringify(body) })
  .then((r) => r.json().catch(() => ({ error: `HTTP ${r.status}` })), (e) => ({ error: String(e) }));
const read = () => fetch("/api/channels").then((r) => (r.ok ? r.json() : null)).catch(() => null);
const button = (text, cls, fn) => { const b = el("button", cls, text); b.type = "button"; b.addEventListener("click", fn); return b; };
const field = (type, label, hint) => {
  const i = el("input", "cfginput"); i.type = type; i.autocomplete = "off"; i.spellcheck = false; i.setAttribute("aria-label", label);
  if (hint) i.placeholder = hint;
  return i;
};
const labelled = (text, input) => { const l = el("label", "cfglabel"); l.append(el("span", null, text), input); return l; };
const row = (...nodes) => { const r = el("div", "cfgrow"); r.append(...nodes); return r; };
/** asked twice: the first click says what it will do */
const twice = (text, sure, fn) => { const b = button(text, "link", () => { if (!b.dataset.sure) { b.dataset.sure = "1"; b.textContent = sure; return; } fn(b); }); return b; };
const list = (v) => v.split(/[,，\s]+/).filter(Boolean);
const when = (iso) => (iso ? new Date(iso).toLocaleString(T("common.locale"), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : T("chan.unknown"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reload = () => document.dispatchEvent(new Event("hh-config"));
const isManage = (key) => key === "channels" || key === "channels.manage";

/** the bridge's install (a connect's, or after a pairing): asked every 3 s, for up to 15 minutes */
async function installed(f) {
  f.say(T("chan.installing"));
  for (let i = 0; i < 300; i++) {
    await sleep(3000);
    const s = (await read())?.install;
    if (!s || s.state === "installing") continue;
    if (s.state === "done") return true;
    f.say(T("chan.installFailed"), true);
    f.add(el("pre", "chanlines", s.lines.slice(-12).join("\n")));
    return false;
  }
  f.say(T("chan.installSlow"), true);
  return false;
}

/** WhatsApp not linked: a pairing code for the account's number, then the bridge installed once the phone has linked it */
function pairing(name, f) {
  const phone = field("tel", T("chan.phone"), T("chan.phoneHint"));
  const go = button(T("chan.getCode"), "primary", async () => {
    go.disabled = true;
    const r = await write("/api/channels/pair", { name, phone: phone.value });
    go.disabled = false;
    if (!r.ok) { f.say(r.error || T("chan.failed"), true); return; }
    phone.value = "";
    const code = el("div", "chancode");
    const stop = button(T("chan.stopPairing"), null, async () => { await write("/api/channels/pair/stop", { name }); });
    code.append(el("p", null, T("chan.codeFor", { phone: r.phone })), el("p", "chancodetext", r.code.length === 8 ? `${r.code.slice(0, 4)}-${r.code.slice(4)}` : r.code), el("p", "hint", T("chan.steps")), stop);
    f.add(code);
    f.say(T("chan.waitingLink"));
    for (;;) {
      await sleep(3000);
      const p = (await read())?.channels.find((c) => c.name === name)?.pairing;
      if (!p || p.state === "waiting") continue;
      code.remove();
      if (p.state !== "linked") { f.say(p.state === "stopped" ? T("chan.pairStopped") : T("chan.pairFailed", { why: p.why || "—" }), true); return; }
      const i = await write("/api/channels/install", {});
      if (!i.ok) { f.say(i.error || T("chan.failed"), true); return; }
      if (await installed(f)) { f.say(T("chan.linked")); reload(); }
      return;
    }
  });
  f.add(el("p", null, T("chan.notLinked")), row(phone, go));
}

/** connect a channel: who may write to it in private (one at least) and in groups, the owner's own id there; QQ's app */
function connect(f) {
  const app = el("select", "cfginput"); app.setAttribute("aria-label", T("chan.app"));
  for (const [v, n] of [["whatsapp", "WhatsApp"], ["qq", "QQ"]]) { const o = el("option", null, n); o.value = v; app.append(o); }
  const allow = field("text", T("chan.allow")), group = field("text", T("chan.groupAllow")), owner = field("text", T("chan.ownerId"));
  const appId = field("text", T("chan.appId")), secret = field("password", T("chan.appSecret"));
  const qq = el("div", "cfggrid");
  qq.append(labelled(T("chan.appId"), appId), labelled(T("chan.appSecret"), secret));
  const hint = el("p", "hint");
  const shape = () => { qq.hidden = app.value !== "qq"; hint.textContent = app.value === "qq" ? T("chan.idsQq") : T("chan.idsWhatsapp"); };
  app.addEventListener("change", shape); shape();
  const grid = el("div", "cfggrid");
  grid.append(labelled(T("chan.allow"), allow), labelled(T("chan.groupAllow"), group), labelled(T("chan.ownerId"), owner));
  const go = button(T("chan.connect"), "primary", async () => {
    if (!list(allow.value).length) { f.say(T("chan.allowNone"), true); allow.focus(); return; }
    go.disabled = true;
    const r = await write("/api/channels/connect", {
      app: app.value, allow: list(allow.value), groupAllow: list(group.value), ownerId: owner.value.trim(),
      ...(app.value === "qq" ? { appId: appId.value.trim(), appSecret: secret.value } : {}),
    });
    secret.value = "";
    if (!r.ok) { go.disabled = false; f.say(r.error || T("chan.failed"), true); return; }
    f.say(T("chan.connected", { name: r.channel }));
    if (!(await installed(f))) { go.disabled = false; return; }
    if (app.value === "whatsapp") { f.say(T("chan.installedPair")); pairing(r.channel, f); }
    else { f.say(T("chan.qqDone")); reload(); }
  });
  f.add(el("h5", null, T("chan.connectTitle")), row(app), grid, hint, qq, row(go), el("p", "hint", T("chan.connectNote")));
}

/** a channel: connected or not, its last messages, who may write, and what the owner can do with it */
function channel(c, f) {
  const state = c.connected === true ? T("chan.connectedSince", { since: when(c.since) })
    : c.connected === false ? (c.down === "logged out" ? T("chan.downLoggedOut") : c.down === "bad credentials" ? T("chan.downBadCredentials") : c.down ? T("chan.downOther", { why: c.down }) : T("chan.notConnected"))
    : T("chan.noAnswer");
  f.add(el("p", null, state), el("p", "hint", T("chan.times", { in: when(c.lastIn), out: when(c.lastOut) })));
  // who may write to it: by last four, every number when asked
  const who = el("p", null, T("chan.who", { dm: c.who.dm.join(", ") || "—", group: c.who.group.join(", ") || "—" }));
  const all = button(T("chan.showAll"), "link", async () => {
    const r = await write("/api/channels/who", { name: c.name });
    if (r.ok) { who.textContent = T("chan.who", { dm: r.dm.join(", ") || "—", group: r.group.join(", ") || "—" }); all.remove(); }
  });
  f.add(c.who.dm.length || c.who.group.length ? row(who, all) : row(who));
  if (c.app === "whatsapp" && !c.linked) pairing(c.name, f);
  const restart = button(T("chan.restart"), null, async () => {
    restart.disabled = true;
    const r = await write("/api/channels/restart", { name: c.name });
    restart.disabled = false;
    f.say(!r.ok ? r.error || T("chan.failed") : r.restarted ? T("chan.restarted") : T("chan.notRunning"), !r.ok);
  });
  const off = twice(T("chan.disconnect"), T("chan.disconnectSure", { name: c.name }), async (b) => {
    b.disabled = true;
    const r = await write("/api/channels/disconnect", { name: c.name });
    if (!r.ok) { b.disabled = false; f.say(r.error || T("chan.failed"), true); return; }
    f.say(T("chan.disconnected", { name: c.name }));
    if (r.keptIn) f.add(el("p", "hint", T("chan.keptIn")), el("code", "cmd", r.keptIn));
    if (r.phoneStillLinked) f.add(el("p", "hint", T("chan.phoneStillLinked")));
    f.add(row(button(T("chan.done"), null, reload)));
  });
  f.add(row(restart, off));
}

/** logins earlier disconnects left of channels that are not connected now: deleted once the owner has read what goes */
function leftovers(s, f) {
  for (const c of s.channels.filter((x) => !x.configured && x.removed > 0)) {
    const line = row(el("span", null, T("chan.leftover", { n: c.removed, name: c.name, date: c.oldestRemoved || "—" })));
    const ask = el("div", "chanask"); ask.hidden = true;
    const what = c.app === "whatsapp" ? T("chan.deleteWhatsapp", { n: c.removed, name: c.name })
      : c.app === "qq" ? T("chan.deleteQq", { n: c.removed, name: c.name }) : T("chan.deleteOther", { n: c.removed, name: c.name });
    const sure = button(T("chan.deleteConfirm"), "danger", async () => {
      sure.disabled = no.disabled = true;
      const r = await write("/api/channels/delete", { name: c.name, confirm: c.name });
      if (!r.ok) { sure.disabled = no.disabled = false; f.say(r.error || T("chan.failed"), true); return; }
      ask.remove(); start.remove();
      f.say(T("chan.deleted", { n: r.deleted, name: c.name }));
      if (r.phoneStillLinked) f.add(el("p", "hint", T("chan.phoneStillDelete")));
      if (r.left.length) f.add(el("p", "hint", T("chan.left")), el("code", "cmd", r.left.join("\n")));
    });
    const no = button(T("chan.deleteCancel"), null, () => { ask.hidden = true; start.hidden = false; });
    ask.append(el("p", null, what), row(sure, no));
    const start = button(T("chan.delete"), "link", () => { ask.hidden = false; start.hidden = true; });
    line.append(start);
    f.add(line, ask);
  }
}

/** the block under a channel's row, or under "Manage channels" */
function channelBlock(key) {
  const box = el("div", "cfg chan");
  const body = el("div", "cfgbody");
  const status = el("p", "status");
  const f = {
    add: (...n) => body.append(...n),
    say: (text, bad) => { status.textContent = text; status.className = bad ? "status bad" : "status"; },
  };
  box.append(el("p", "hint", T("cfg.restart")), body, status);
  read().then((s) => {
    if (!s) { body.append(el("p", "hint offline", T("env.failed"))); return; }
    if (isManage(key)) { connect(f); leftovers(s, f); return; }
    const c = s.channels.find((x) => `channel.${x.name}` === key);
    if (!c) body.append(el("p", "hint", T("chan.gone")));
    else channel(c, f);
  });
  return box;
}

export { channelBlock };
/** the rows it takes, whatever their fix says (hh env still prints the commands) */
export const claims = (key) => isManage(key) || key.startsWith("channel.");
export const labelOf = (key) => (isManage(key) ? T("chan.manage") : T("env.open"));

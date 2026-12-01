"use strict";
// Settings → environment: what the app may change of the role's config (routes/config.ts, src/config-write.ts), in a block
// opened under the item's row: a tier's model (tried with Claude before it is kept), Claude Code's environment one
// variable at a time (the names are shown, a value is only ever typed), the time zone, the language it speaks, its day,
// its evening reflection. Each change is written with the old file kept beside it, and the role restarts once, when it is
// calm, to take it up. The reflection's list is a file of the role's, not config: saved only after the owner has seen
// which lines change, and never over a list the role changed meanwhile (then the changes are shown again against its).
import { HH, T } from "./i18n.js";
import { el } from "./core.js";

const write = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-hh-console": "1" }, body: JSON.stringify(body) })
  .then((r) => r.json().catch(() => ({ error: `HTTP ${r.status}` })), (e) => ({ error: String(e) }));
const post = (changes) => write("/api/config", { changes });
const read = () => fetch("/api/config").then((r) => (r.ok ? r.json() : null)).catch(() => null);
const button = (text, cls, fn) => { const b = el("button", cls, text); b.type = "button"; b.addEventListener("click", fn); return b; };
const field = (type, value, label) => {
  const i = el("input", "cfginput"); i.type = type; i.value = value ?? ""; i.autocomplete = "off"; i.spellcheck = false; i.setAttribute("aria-label", label);
  return i;
};
const row = (...nodes) => { const r = el("div", "cfgrow"); r.append(...nodes); return r; };
const label = (text, input) => { const l = el("label", "cfglabel"); l.append(el("span", null, text), input); return l; };
const select = (values, now, label, name = (v) => v) => {
  const s = el("select", "cfginput"); s.setAttribute("aria-label", label);
  for (const v of values) { const o = el("option", null, name(v)); o.value = v; o.selected = v === now; s.append(o); }
  return s;
};

/** a change sent from btn (busy while it goes); its answer said under the form; true when it was written */
async function send(f, changes, btn, busy = T("cfg.saving")) {
  const was = btn.textContent;
  btn.disabled = true; btn.textContent = busy;
  const r = await post(changes);
  btn.disabled = false; btn.textContent = was;
  if (!r.ok) { f.say(r.error || T("cfg.failed"), true); return false; }
  f.say(T("cfg.saved"));
  // the rows above say what the file says now
  document.dispatchEvent(new Event("hh-config"));
  return true;
}

/** a tier's model: one of those HH knows, or typed; tried with Claude (a few tokens) before it is kept */
const model = (tier) => (c, f) => {
  const list = el("datalist"); list.id = `cfgmodels-${tier}`;
  for (const m of c.known) { const o = el("option"); o.value = m; list.append(o); }
  const i = field("text", c.models[tier], T("cfg.model", { tier })); i.setAttribute("list", list.id);
  const go = button(T("cfg.tryKeep"), "primary", async () => {
    const v = i.value.trim();
    if (!v || v === c.models[tier]) { i.focus(); return; }
    if (await send(f, { [`models.${tier}`]: v }, go, T("cfg.trying"))) c.models[tier] = v;
  });
  f.add(row(i, go), list, el("p", "hint", T("cfg.modelNote")));
};

/** Claude Code's environment: each name with a new value to set or a removal (asked twice); a variable added */
function kernelEnv(c, f) {
  const list = el("ul", "cfgenv");
  for (const name of c.envNames) {
    const v = field("password", "", T("cfg.envValue", { name })); v.placeholder = T("cfg.envNewValue");
    const set = button(T("cfg.envSet"), null, async () => { if (!v.value) { v.focus(); return; } if (await send(f, { [`kernel.env.${name}`]: v.value }, set)) v.value = ""; });
    const del = button(T("cfg.envRemove"), "link", async () => {
      if (!del.dataset.sure) { del.dataset.sure = "1"; del.textContent = T("cfg.envSure", { name }); return; }
      if (await send(f, { [`kernel.env.${name}`]: null }, del)) f.again();
    });
    const li = el("li");
    li.append(el("code", null, name), v, set, del);
    list.append(li);
  }
  if (!c.envNames.length) list.append(el("li", "hint", T("cfg.envNone")));
  const name = field("text", "", T("cfg.envName")); name.placeholder = T("cfg.envName");
  const value = field("password", "", T("cfg.envValueOf")); value.placeholder = T("cfg.envValueOf");
  const add = button(T("cfg.envAdd"), null, async () => {
    const n = name.value.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) { f.say(T("cfg.envBadName"), true); name.focus(); return; }
    if (!value.value) { value.focus(); return; }
    if (await send(f, { [`kernel.env.${n}`]: value.value }, add)) f.again();
  });
  f.add(list, row(name, value, add), el("p", "hint", T("cfg.envNote")));
}

function timezone(c, f) {
  const zones = Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : [c.timezone];
  const s = select(zones.includes(c.timezone) ? zones : [c.timezone, ...zones], c.timezone, T("cfg.timezone"));
  const go = button(T("cfg.save"), "primary", () => s.value !== c.timezone && send(f, { "schedule.timezone": s.value }, go).then((ok) => { if (ok) c.timezone = s.value; }));
  f.add(row(s, go));
}

function language(c, f) {
  const s = select(["zh", "en"], c.lang ?? HH.lang, T("cfg.lang"), (v) => T("shell.lang." + v));
  const go = button(T("cfg.save"), "primary", () => s.value !== c.lang && send(f, { lang: s.value }, go).then((ok) => { if (ok) c.lang = s.value; }));
  const warn = el("span", "hint", T("cfg.langWarn"));
  f.add(row(s, go, warn), el("p", "hint", T("cfg.langNote")));
}

/** its day: when it sleeps, its focus times and how long each is, how often it wanders */
function day(c, f) {
  const night = field("time", c.nightSleep, T("cfg.night"));
  const slots = field("text", c.focusSlots.join(", "), T("cfg.focus")); slots.placeholder = "07:30, 13:00";
  const minutes = field("number", c.focusMinutes, T("cfg.focusMinutes")); minutes.min = "5"; minutes.max = "240";
  const wander = field("number", c.wanderEveryMinutes, T("cfg.wander")); wander.min = "5";
  const go = button(T("cfg.save"), "primary", () => {
    const changes = {};
    if (night.value !== c.nightSleep) changes["schedule.nightSleep"] = night.value;
    const s = slots.value.split(/[,\s]+/).filter(Boolean);
    if (s.join() !== c.focusSlots.join()) changes["schedule.focusSlots"] = s;
    if (Number(minutes.value) !== c.focusMinutes) changes["schedule.focusMinutes"] = Number(minutes.value);
    if (Number(wander.value) !== c.wanderEveryMinutes) changes["schedule.wanderEveryMinutes"] = Number(wander.value);
    if (!Object.keys(changes).length) return;
    send(f, changes, go).then((ok) => { if (ok) f.again(); });
  });
  const grid = el("div", "cfggrid");
  grid.append(label(T("cfg.night"), night), label(T("cfg.focus"), slots), label(T("cfg.focusMinutes"), minutes), label(T("cfg.wander"), wander));
  f.add(grid, row(go), el("p", "hint", T("cfg.nightNote")));
}

/** the evening reflection: on or off, how long before the night's sleep it starts, how long it lasts at most */
function reflect(c, f) {
  const r = c.reflect;
  const on = el("input"); on.type = "checkbox"; on.checked = r.enabled;
  const check = el("label", "cfgcheck"); check.append(on, el("span", null, T("cfg.reflectOn")));
  const lead = field("number", r.leadMinutes, T("cfg.reflectLead")); lead.min = "3"; lead.max = "120";
  const minutes = field("number", r.minutes, T("cfg.reflectMinutes")); minutes.min = "3"; minutes.max = "60";
  const go = button(T("cfg.save"), "primary", () => {
    const changes = {};
    if (on.checked !== r.enabled) changes["schedule.reflect.enabled"] = on.checked;
    if (Number(lead.value) !== r.leadMinutes) changes["schedule.reflect.leadMinutes"] = Number(lead.value);
    if (Number(minutes.value) !== r.minutes) changes["schedule.reflect.minutes"] = Number(minutes.value);
    if (!Object.keys(changes).length) return;
    send(f, changes, go).then((ok) => { if (ok) f.again(); });
  });
  const grid = el("div", "cfggrid");
  grid.append(label(T("cfg.reflectLead"), lead), label(T("cfg.reflectMinutes"), minutes));
  f.add(check, grid, row(go), el("p", "hint", T("cfg.reflectNote")));
}

/** which lines of a are taken out (−) and which of b put in (+), in order: a longest common run of lines (a list is short) */
function lineChanges(a, b) {
  const lines = (t) => { const s = t.replace(/\n+$/, ""); return s ? s.split("\n") : []; };
  const x = lines(a), y = lines(b);
  const L = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { i++; j++; }
    else if (j < y.length && (i === x.length || L[i][j + 1] >= L[i + 1][j])) out.push(["+", y[j++]]);
    else out.push(["−", x[i++]]);
  }
  return out;
}

/** the reflection's list: edited as text, then the lines that change shown, then saved over the version that was read */
async function topics(_c, f) {
  const now = await fetch("/api/reflect/topics").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!now) { f.add(el("p", "hint offline", T("env.failed"))); return; }
  let base = now.text, version = now.version;
  const area = el("textarea", "cfgtopics"); area.value = now.text; area.spellcheck = false; area.setAttribute("aria-label", T("cfg.topics"));
  area.rows = Math.min(24, Math.max(8, now.text.split("\n").length + 1));
  const shown = el("div", "cfgdiff"); shown.hidden = true;
  const editing = (yes) => { area.readOnly = !yes; shown.hidden = yes; review.hidden = !yes; save.hidden = yes; back.hidden = yes; };
  /** the lines that would change, against the list as it was read (or as the role has it now); false when none */
  const show = () => {
    const d = lineChanges(base, area.value);
    if (!d.length) { editing(true); f.say(T("cfg.topicsSame")); return false; }
    const line = ([k, text]) => { const r = el("div", k === "+" ? "add" : "del"); r.append(el("span", "mark", k), el("span", "line", text)); return r; };
    shown.replaceChildren(el("p", "hint", T("cfg.topicsDiff")), ...d.map(line));
    editing(false);
    return true;
  };
  const review = button(T("cfg.topicsReview"), "primary", () => { f.say(""); show(); });
  const back = button(T("cfg.topicsBack"), null, () => { f.say(""); editing(true); area.focus(); });
  const save = button(T("cfg.topicsSave"), "primary", async () => {
    save.disabled = true;
    const r = await write("/api/reflect/topics", { text: area.value, version });
    save.disabled = false;
    // the role changed it after it was read: nothing was written; the owner looks again, against its list
    if (r.why === "changed") { base = r.text; version = r.version; if (show()) f.say(r.error, true); return; }
    if (!r.ok) { f.say(r.error || T("cfg.failed"), true); return; }
    base = area.value; version = r.version;
    editing(true);
    f.say(T("cfg.topicsSaved", { n: r.topics }));
    document.dispatchEvent(new Event("hh-config"));
  });
  editing(true);
  if (!now.there) f.add(el("p", "hint", T("cfg.topicsNone")));
  f.add(area, el("p", "hint", T("cfg.topicsHint")), shown, row(review, save, back));
}

/** hhd answering: a restart once it is calm (as a changed setting is taken up); not answering, the row has the command */
async function restart(c, f) {
  const s = (await fetch("/api/status").then((r) => (r.ok ? r.json() : null)).catch(() => null))?.status ?? {};
  const go = button(T("cfg.restartNow"), "primary", async () => {
    go.disabled = true;
    const r = await write("/api/restart", {});
    if (!r.ok) { go.disabled = false; f.say(r.error || T("cfg.failed"), true); return; }
    f.say(T("cfg.restartAsked"));
  });
  // asked for already (or a change waits to be taken up): it restarts once, whatever is clicked
  if (s.restartPending || s.configPending) { go.disabled = true; f.say(T("cfg.restartWaiting")); }
  f.add(row(go));
}

const EDITORS = {
  "models.opus": model("opus"), "models.sonnet": model("sonnet"), "models.haiku": model("haiku"),
  "kernel.env": kernelEnv, "schedule.timezone": timezone, lang: language, "schedule.day": day, "service.hhd": restart,
  "schedule.reflect": reflect, "reflect.topics": topics,
};

/** the block for an item the app can change: what it says first (the role restarts once, when calm), then its form */
function configBlock(key) {
  const box = el("div", "cfg");
  const body = el("div", "cfgbody");
  const status = el("p", "status");
  const f = {
    add: (...n) => body.append(...n),
    say: (text, bad) => { status.textContent = text; status.className = bad ? "status bad" : "status"; },
    again: async () => {
      const c = await read();
      if (!c) { body.replaceChildren(el("p", "hint offline", T("env.failed"))); return; }
      body.replaceChildren();
      // a restart writes no config, nor does the reflection's list (a file in the workspace): only the changes need the file
      if (!c.writable && key !== "service.hhd" && key !== "reflect.topics") { body.append(el("p", "status bad", T("cfg.noConfig"))); return; }
      EDITORS[key](c, f);
    },
  };
  box.append(el("p", "hint", key === "service.hhd" ? T("cfg.restartLead") : key === "reflect.topics" ? T("cfg.topicsLead") : T("cfg.restart")), body, status);
  f.again();
  return box;
}

export { configBlock };
export const editable = (key) => key in EDITORS;
/** the word on the row's button */
export const labelOf = (key) => (key === "service.hhd" ? T("cfg.restartButton") : key === "reflect.topics" ? T("cfg.topicsButton") : T("cfg.change"));

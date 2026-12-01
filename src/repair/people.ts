// The deploy's people check (repair.peopleCheck, 11-27): names on the role's own people list (its registry and the people of
// its event memory, read as the role, read-only) in the lines this deploy adds (git diff from..to, the "+" lines). Only the
// added lines: what was there before was checked when it came in. The matching is src/names-match.ts.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { nameMatcher } from "../names-match.ts";

/** The strings on the role's people list: the registry's keys, names, aliases and handles; the event memory's people's names and aliases */
export function peopleNames(registry: Record<string, unknown>, dbPath: string): string[] {
  const out: string[] = [];
  const add = (x: unknown): void => { if (typeof x === "string" && x.trim()) out.push(x); };
  for (const [key, e] of Object.entries(registry)) {
    if (key.startsWith("_")) continue;
    add(key);
    if (!e || typeof e !== "object") continue;
    const r = e as { name?: unknown; aliases?: unknown; handles?: unknown };
    add(r.name);
    if (Array.isArray(r.aliases)) r.aliases.forEach(add);
    if (r.handles && typeof r.handles === "object") for (const hs of Object.values(r.handles)) if (Array.isArray(hs)) hs.forEach(add);
  }
  if (!existsSync(dbPath)) return out;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mem_entity'").get()) return out;
    for (const row of db.prepare("SELECT name, aliases FROM mem_entity WHERE kind = 'person'").all() as Array<{ name: unknown; aliases: unknown }>) {
      add(row.name);
      try { const a: unknown = JSON.parse(String(row.aliases ?? "[]")); if (Array.isArray(a)) a.forEach(add); } catch { /* aliases not JSON: the name is enough */ }
    }
  } finally { db.close(); }
  return out;
}

/** The lines from..to adds: the file, the line's number in the new file, its text (a binary file and a deletion add none) */
export function addedLines(gitDir: string, from: string, to: string): Array<{ file: string; line: number; text: string }> {
  const diff = execFileSync("git", ["-C", gitDir, "-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames", from, to], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  const out: Array<{ file: string; line: number; text: string }> = [];
  let file = "", line = 0, hunk = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) { file = ""; hunk = false; continue; }
    if (!hunk && l.startsWith("+++ ")) { file = l.startsWith("+++ b/") ? l.slice(6) : ""; continue; }
    if (l.startsWith("@@")) { hunk = true; line = Number(/\+(\d+)/.exec(l)?.[1] ?? 0); continue; }
    if (hunk && l.startsWith("+")) { if (file) out.push({ file, line, text: l.slice(1) }); line += 1; }
  }
  return out;
}

/** Which of the names the added lines hold: each name with its places (file:line), and how many places in all */
export interface PeopleFound { words: Array<{ word: string; places: string[] }>; places: number }

export function peopleCheck(o: { gitDir: string; from: string; to: string; names: readonly string[]; allow: readonly string[] }): PeopleFound {
  const match = nameMatcher(o.names, o.allow);
  const by = new Map<string, string[]>();
  for (const a of addedLines(o.gitDir, o.from, o.to)) {
    for (const w of match(a.text)) by.set(w, [...(by.get(w) ?? []), `${a.file}:${a.line}`]);
  }
  return { words: [...by].map(([word, places]) => ({ word, places })), places: [...by.values()].reduce((n, p) => n + p.length, 0) };
}

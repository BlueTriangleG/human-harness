// Which of a role's people a line names: the matching the team's people-match.py has been used with on our trees, as a pure
// function (the deploy's people check, src/repair/people.ts, gives it the role's own list). Normalised NFKC and lower case:
// - a run of two or more CJK characters: as a substring
// - one CJK character: only alone (no CJK character on either side), so a common word holding it is not a hit
// - letters and digits, three or more: between non-[a-z0-9]; two: only as "guest-xx", quoted, or followed by a colon
// - a whole name of three or more with other characters (a space, a dot): as a substring
// - digits alone are not names here; the allow words are skipped

const CJK = "\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff";
const cjkRun = new RegExp(`[${CJK}]+`, "g");
const cjkOnly = new RegExp(`^(?:[${CJK}]+|[a-z0-9]+)$`);
const cjk1 = new RegExp(`[${CJK}]`);
const norm = (s: string): string => s.normalize("NFKC").toLowerCase().trim();
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Kind = "cjk" | "one" | "lat" | "whole";

/** A matcher for these names: given a line, the names' pieces it holds (normalised), each once */
export function nameMatcher(names: readonly string[], allow: readonly string[] = []): (line: string) => string[] {
  const skip = new Set(allow.map(norm).filter(Boolean));
  const kinds = new Map<string, Kind>();
  for (const raw of names) {
    const s = norm(raw);
    if (!s || skip.has(s)) continue;
    const parts: Array<[string, "cjk" | "lat" | "whole"]> = [...s.matchAll(cjkRun)].map((m) => [m[0], "cjk"]);
    for (const m of s.matchAll(/[a-z0-9]+/g)) parts.push([m[0], "lat"]);
    if (!cjkOnly.test(s) && [...s].length >= 3) parts.push([s, "whole"]);
    for (const [t, k] of parts) {
      if (skip.has(t) || (k === "lat" && (t.length < 2 || /^\d+$/.test(t)))) continue;
      kinds.set(t, k === "cjk" && [...t].length === 1 ? "one" : k);
    }
  }
  const of = (k: Kind, min = 0, max = Infinity) => [...kinds].filter(([t, kk]) => kk === k && [...t].length >= min && [...t].length <= max).map(([t]) => t);
  const multi = [...of("cjk"), ...of("whole")].sort((a, b) => b.length - a.length);
  const lat3 = of("lat", 3).sort((a, b) => b.length - a.length), lat2 = of("lat", 2, 2), one = of("one");
  const alts = [
    ...(multi.length ? [`(?:${multi.map(esc).join("|")})`] : []),
    ...(lat3.length ? [`(?<![a-z0-9])(?:${lat3.map(esc).join("|")})(?![a-z0-9])`] : []),
    ...(lat2.length ? [`(?<![a-z0-9])(?:${lat2.map(esc).join("|")})(?![a-z0-9])`] : []),
    ...(one.length ? [`[${one.map(esc).join("")}]`] : []),
  ];
  if (!alts.length) return () => [];
  const rx = new RegExp(alts.join("|"), "gu");
  return (line) => {
    const n = norm(line);
    const found = new Set<string>();
    for (const m of n.matchAll(rx)) {
      const t = m[0], at = m.index!, end = at + t.length, k = kinds.get(t);
      if (!k) continue;
      if (k === "lat" && t.length === 2 && !/(?:guest-|["'`])$/.test(n.slice(0, at)) && !/^\s*:/.test(n.slice(end))) continue;
      if (k === "one" && ((at > 0 && cjk1.test(n[at - 1]!)) || (end < n.length && cjk1.test(n[end]!)))) continue;
      found.add(t);
    }
    return [...found];
  };
}

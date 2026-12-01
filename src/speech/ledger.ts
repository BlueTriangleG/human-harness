// 电话那一路每天的账（#0099）：花了多少美元、打了多少分钟，按她那个时区的日子分开记（跨午夜的一通拆进两天），留最近 7 天。
// 存成一条 kv（JSON：{ "2026-11-21": { usd, minutes }, … }）；以前只记一天的旧样子 { day, usd, minutes } 也认得。

export interface Ledger {
  /** 今天的 */
  today(): { usd: number; minutes: number };
  /** 往 at 那一天加（不给就是今天） */
  add(usd: number, minutes: number, at?: number): void;
  /** from 那一天过完以后的第一刻（午夜），找到秒；to 还在 from 那一天就是 to */
  midnightAfter(from: number, to: number): number;
}

type Book = Record<string, { usd: number; minutes: number }>;

const KEEP_DAYS = 7;

export function kvLedger(o: { get: () => string | null | undefined; set: (v: string) => void; dayOf: (at: number) => string; now: () => number }): Ledger {
  const read = (): Book => {
    let v: unknown = null;
    try { v = JSON.parse(o.get() ?? "null"); } catch { /* 坏了就从头记 */ }
    if (!v || typeof v !== "object") return {};
    const old = v as { day?: unknown; usd?: unknown; minutes?: unknown };
    if (typeof old.day === "string") return { [old.day]: { usd: Number(old.usd ?? 0), minutes: Number(old.minutes ?? 0) } };
    return v as Book;
  };
  return {
    today: () => read()[o.dayOf(o.now())] ?? { usd: 0, minutes: 0 },
    midnightAfter: (from, to) => {
      const d = o.dayOf(from);
      if (o.dayOf(to) === d) return to;
      let lo = from, hi = to;
      while (hi - lo > 1_000) { const mid = Math.floor((lo + hi) / 2); if (o.dayOf(mid) === d) lo = mid; else hi = mid; }
      return hi;
    },
    add: (usd, minutes, at = o.now()) => {
      const book = read();
      const day = o.dayOf(at);
      const was = book[day] ?? { usd: 0, minutes: 0 };
      book[day] = { usd: was.usd + usd, minutes: was.minutes + minutes };
      const keep = Object.keys(book).sort().slice(-KEEP_DAYS);
      o.set(JSON.stringify(Object.fromEntries(keep.map((k) => [k, book[k]!]))));
    },
  };
}

/** 一通电话从 from 到 to：分钟按午夜拆开，记进它跨过的每一天 */
export function addCallMinutes(l: Ledger, from: number, to: number): void {
  let a = from;
  for (let m = l.midnightAfter(a, to); m < to; m = l.midnightAfter(a, to)) {
    l.add(0, (m - a) / 60_000, a);
    a = m;
  }
  l.add(0, (to - a) / 60_000, to);
}

/** [from, to] 里落在 to 那一天的分钟（跨了午夜只算午夜以后的） */
export function todaysMinutes(l: Ledger, from: number, to: number): number {
  let a = from;
  for (let m = l.midnightAfter(a, to); m < to; m = l.midnightAfter(a, to)) a = m;
  return (to - a) / 60_000;
}

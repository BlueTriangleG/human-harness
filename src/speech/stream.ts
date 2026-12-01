// 边出字边配音（#0099 第 2 步）：speech 区说的话一段一段流过来（say-part），这里按分句攒起来，攒好一句就过滤网、交给配音，
// 不等整段说完。分句的断点：标点，或者两个汉字中间的空格（Haiku 拿空格当停顿：「好 我去查 查完告诉你」）。
// - 一句不到 MIN_CHARS 个字（「好」「在呢，」）先不交，跟下一句一起；句末（。！？换行）不等
// - 开头那条分析只在交出去的第一段之前认；行首的规矩只对行首那段
// - 断点的标点（逗号句号）跟着这一句一起交，滤网只过句子本身（不然它收尾时会把句末的逗号去掉）；空格断点不交
// - 一共最多 maxChars 个字：放不下的那一句和后面的都不交
// - 没闭合的标签（<thinking>…）、JSON（{"…）、内心括号（（内心：…）、40 个字内的括号（#0140）从开头那个起先憋着，等闭合了、或者这一轮完了，
//   再整段过滤（不然里面的逗号会把它切成两半，两半都认不出来，review0099a）；一句里有工具名的，只在标点处断
// 交出去的拼起来，就是整段过滤网留下的（不算空白）。
import { B } from "../lang/index.ts";
import { TOOL_NAMES, speechFilter } from "./filter.ts";

/** 一句至少这么多字才单独交 */
const MIN_CHARS = 4;

const len = (s: string): number => Array.from(s.trim()).length;

/**
 * 标签、JSON、内心括号占的范围：闭合了的给 [起, 止)，里面的断点不切；没闭合的给 hold（从那个字起都等着）
 */
function guarded(buf: string): { ranges: Array<[number, number]>; hold: number } {
  const f = B.forms.speech;
  const ranges: Array<[number, number]> = [];
  const open: number[] = [];
  for (const m of buf.matchAll(/<([a-z_]+)[^>]*>/gi)) {
    const close = buf.indexOf(`</${m[1]}>`, m.index! + m[0].length);
    if (close < 0) open.push(m.index!); else ranges.push([m.index!, close + m[1]!.length + 3]);
  }
  const partial = /<\/?[a-z_]*$/i.exec(buf);   // 一个标签还没写完
  if (partial) open.push(partial.index);
  for (const m of buf.matchAll(/\{\s*("|$)/g)) {
    const close = buf.indexOf("}", m.index!);
    if (close < 0) open.push(m.index!); else ranges.push([m.index!, close + 1]);
  }
  for (let from = 0; ;) {
    const m = f.innerOpen.exec(buf.slice(from));
    if (!m) break;
    const a = from + m.index, rest = buf.slice(a + m[0].length), c = f.innerClose.exec(rest);
    if (!c) { open.push(a); break; }
    ranges.push([a, a + m[0].length + c.index + c[0].length]);
    from = a + m[0].length + c.index + c[0].length;
  }
  // 括号（#0140）：bracketMax 个字以内闭合的，里面的逗号不切（「（电话里，一两句口语）」整块过滤）；还没闭合、离开口不到 bracketMax 个字的先等
  for (const m of buf.matchAll(f.bracketOpen)) {
    const a = m.index!, rest = buf.slice(a + m[0].length, a + m[0].length + f.bracketMax + 1), c = f.innerClose.exec(rest);
    if (c) ranges.push([a, a + m[0].length + c.index + c[0].length]);
    else if (buf.length - a - m[0].length <= f.bracketMax) open.push(a);
  }
  return { ranges, hold: open.length ? Math.min(...open) : -1 };
}

export class ClauseStream {
  private buf = "";
  private started = false;
  private lineStart = true;
  private total = 0;
  private done = false;
  readonly dropped: string[] = [];
  private readonly o: { maxChars: number; emit: (text: string) => void };

  constructor(o: { maxChars: number; emit: (text: string) => void }) { this.o = o; }

  /** 又流过来一段 */
  push(text: string): void {
    if (this.done) return;
    this.buf += text;
    this.drain(false);
  }

  /**
   * 先交出去，不结束（#0099 第 9 步）：快脑出了半句、停住了（多半在写工具的参数，hand_off「等我一下」），压着的先交，
   * 不管够不够 4 个字、有没有断点；后面来的照常收。没闭合的标签、JSON、内心括号不放：那段照旧等它闭合或这一轮完了再整段过滤。
   * 11-21 01:57 那句短话没标点、不到 4 个字，憋到这一轮完才交，首字以后晚了 2.5 s
   */
  flush(): void {
    if (this.done) return;
    this.drain(false);
    const hold = guarded(this.buf).hold;
    const upTo = hold >= 0 ? hold : this.buf.length;
    const body = this.buf.slice(0, upTo);
    if (!body.trim()) return;
    this.buf = this.buf.slice(upTo);
    this.hand(body, "");
  }

  /** 说完了：剩下的那截也交 */
  end(): void {
    if (!this.done) this.drain(true);
    this.buf = "";
  }

  /** What is still held, not yet handed over (#0152: end_call with the reason done looks at what was said so far, this included) */
  pending(): string { return this.buf; }

  /** 不再交了（被打断）：后面来的都丢 */
  stop(): void { this.done = true; this.buf = ""; }

  /** 还压着、没交出去的扔掉（内核作废了这一段，换退路模型重答） */
  reset(): void { if (!this.done) this.buf = ""; }

  private drain(final: boolean): void {
    const f = B.forms.speech;
    for (;;) {
      let cut: { body: number; end: number; delim: string } | null = null;
      const g = guarded(this.buf);
      for (const m of this.buf.matchAll(f.chunkEnd)) {
        const body = m.index!, end = body + m[0].length;
        if (!final && g.hold >= 0 && end > g.hold) break;   // 那之后的等它闭合
        if (g.ranges.some(([a, b]) => body >= a && body < b)) continue;   // 标签、JSON、内心括号里面的断点不切
        if (!m[0].trim() && TOOL_NAMES.test(this.buf.slice(0, body))) continue;   // 工具名那一句：空格处不断
        if (end === this.buf.length && !final && !f.sentenceBreak.test(m[0])) continue;   // 断点后面的字还没来，空格算不算断点还说不定
        if (len(this.buf.slice(0, body)) >= MIN_CHARS || f.sentenceBreak.test(m[0])) { cut = { body, end, delim: m[0] }; break; }
      }
      if (!cut) {
        if (!final || !this.buf.trim()) return;
        cut = { body: this.buf.length, end: this.buf.length, delim: "" };
      }
      const body = this.buf.slice(0, cut.body);
      this.buf = this.buf.slice(cut.end);
      this.hand(body, cut.delim);
      if (this.done) return;
    }
  }

  private hand(body: string, delim: string): void {
    const atLineStart = this.lineStart;
    this.lineStart = delim.includes("\n");
    const r = speechFilter(body, { maxChars: Number.MAX_SAFE_INTEGER, atStart: !this.started, atLineStart });
    this.dropped.push(...r.dropped);
    if (!r.text) return;
    const text = r.text + delim.trim();   // 标点跟着这一句；空格不要
    const n = len(text);
    if (this.total + n > this.o.maxChars) {
      if (this.total === 0) this.emit(Array.from(text).slice(0, this.o.maxChars).join(""));   // 头一句就超长：硬截
      else this.dropped.push(text);
      this.done = true;
      return;
    }
    this.emit(text);
  }

  private emit(text: string): void {
    this.started = true;
    this.total += len(text);
    this.o.emit(text);
  }
}

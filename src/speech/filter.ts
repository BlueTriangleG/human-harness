// 电话里念出来之前过的一道网（#0099）。快脑（Haiku 关思考）会把自己的分析、英文旁白、工具名、网址、编号当话念出来
// （research/ttft-2026-11-20.md 实测），这些不靠它自觉。总原则（主人「说话错点没事」）：宁可漏，不许删错。
// 靠正则认中文口语里的旁白做不到高精度（「所以我去安慰她了」本来就是人话），所以旁白只认它自己的两句原话，
// 只在整段开头；别的旁白靠 speech 区的说明去防，偶尔漏一句认了（岚，review0099a 第三轮后定）。只删：
// - 网址、标签（连里面的字）、JSON、B站视频号、单号/编号后面那串号码、括号里的动作词、行首的「回复：」：就地删掉
// - 工具名：连它所在的分句（分句只按标点断）
// - 开头的「这是一个语音电话场景」（语言包里的 narration；「用户在问」第四轮也撤了）
// - 开头的一对括号、后面还有话（#0140：「（电话里，一两句口语） 嗯…」只删括号）；哪儿都删像舞台说明的括号（stageNote），别的括号不动
// - 钟点日期只在一看就是的时候改成口语，数字不改成日期或钟点；太长的在句末截断，不截半个字
// 丢掉的只进日志，central 里只记真念出来的那版。认哪种语言的字眼放在语言包里（B.forms.speech），这里只有跟语言无关的。
import { B } from "../lang/index.ts";

export interface Filtered {
  /** 念出来的 */
  text: string;
  /** 丢掉的（含超长截掉的那截），只进日志 */
  dropped: string[];
}

/** 就地删掉的，跟语言无关：标签连里面的字、单个标签、JSON、网址（裸域名只认小写，ASP.NET 这种不算）、B站视频号 */
const SPANS: RegExp[] = [
  /<([a-z_]+)[^>]*>[\s\S]*?<\/\1>/gi,
  /<\/?[a-z_]+[^>]*>/gi,
  /\{\s*"[^{}]*\}/g,
  /\b[a-z0-9-]+\.(com|cn|net|io|tv|org)\b(\/\S*)?/g,
  /BV[0-9A-Za-z]{10}/g,
];

/** 删它所在分句的，跟语言无关：工具名 */
export const TOOL_NAMES = /\b(hand_off|end_call|tool_use)\b/i;

const global = (re: RegExp): RegExp => new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);

/** 工具名所在的分句（按标点断）去掉，断点一起去掉 */
function withoutToolClauses(text: string, dropped: string[]): string {
  const f = B.forms.speech;
  let out = "", a = 0;
  const piece = (b: number, e: number) => {
    const clause = text.slice(a, b);
    if (TOOL_NAMES.test(clause)) dropped.push(clause.trim()); else out += text.slice(a, e);
  };
  for (const m of text.matchAll(global(f.punctEnd))) {
    const b = m.index!, e = b + m[0].length;
    if (e <= a) continue;
    piece(b, e);
    a = e;
  }
  if (a < text.length) piece(text.length, text.length);
  return out;
}

/**
 * atStart：这是它这一轮说的话的开头（流式时只有交出去的第一段是；开头那条分析只在这里认）；
 * atLineStart：这一段从一行的开头起（行首的列表记号、「回复：」只在这里认）。不写都算是
 */
export function speechFilter(raw: string, o: { maxChars: number; atStart?: boolean; atLineStart?: boolean }): Filtered {
  const f = B.forms.speech;
  const dropped: string[] = [];
  // 每行开头的列表记号（「（1）」要后面有空格，或者至少两行都这样开头）、「回复：」、markdown 的加粗和反引号先去掉
  const rawLines = raw.split("\n");
  const run = rawLines.filter((l) => f.listRun.test(l)).length >= 2;
  const head = (l: string, i: number) => (i > 0 || o.atLineStart !== false ? (run ? l.replace(f.listRun, "") : l).replace(f.listMark, "").replace(f.label, "") : l);
  let text = rawLines.map((l, i) => head(l, i).replace(/\*\*|__|`/g, "")).join("\n");
  // 开头那句它自己的分析
  for (let again = o.atStart !== false; again;) {
    again = false;
    for (const re of Object.values(f.narration)) {
      const m = re.exec(text);
      if (m && m[0].trim()) { dropped.push(m[0].trim()); text = text.slice(m[0].length); again = true; }
    }
  }
  for (const re of [f.link, ...SPANS, f.idNumber, f.actions, f.stageNote]) text = text.replace(global(re), (m) => { dropped.push(m); return " "; });
  text = withoutToolClauses(text, dropped);
  text = f.spoken(f.tidy(text.replace(/[ \t]{2,}/g, " ").split("\n").map((l) => l.trim()).join("\n"))).trim();
  return { text: cut(text, o.maxChars, dropped), dropped: dropped.filter(Boolean) };
}

/** 超长的在最后一个句末（没有就分句末）截断；按字算，不截半个字 */
function cut(text: string, max: number, dropped: string[]): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max).join("");
  const f = B.forms.speech;
  const end = (re: RegExp): number => { let at = -1; for (const m of head.matchAll(global(re))) at = m.index! + m[0].length; return at; };
  const at = [end(f.sentenceEnd), end(f.punctEnd)].find((x) => x > 0) ?? head.length;
  const out = head.slice(0, at).trimEnd();
  dropped.push(text.slice(out.length).trim());
  return out;
}

// 电话里许时间（#0099 第 3 步）：管住它的是规矩（电话那段规矩写了「不答应也不否认」和反例）。这里只看、只记：
// 回话按小句切开（语言包的 chunkEnd），像在许时间的小句（语言包的 promiseTime；问句、复述他和别人的话不算，reportedTime）
// 交给调用的记一笔，原话照样说出去——拿来量规矩还漏多少（岚 11-21：换话会误伤，review0099a 复审 30 句正常话误伤 5 句）。
import { B } from "../lang/index.ts";

/** 这一小句（带着收尾的标点）像不像在许时间 */
export function promisesTime(clause: string): boolean {
  const f = B.forms.speech;
  const piece = clause.trim();
  const body = piece.replace(f.chunkEnd, "").trim();
  if (!body || f.reportedTime.test(body) || f.questionEnd.test(piece) || f.pastTime.test(body)) return false;
  return f.promiseTime.some((re) => re.test(body));
}

/** 一段回话里像在许时间的小句（原话，去掉收尾标点） */
export function timePromises(text: string): string[] {
  const f = B.forms.speech;
  const out: string[] = [];
  let from = 0;
  const check = (piece: string) => { if (promisesTime(piece)) out.push(piece.replace(f.chunkEnd, "").trim()); };
  for (const m of text.matchAll(f.chunkEnd)) {
    const end = m.index! + m[0].length;
    check(text.slice(from, end));
    from = end;
  }
  if (from < text.length) check(text.slice(from));
  return out;
}

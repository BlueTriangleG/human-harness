// 电话的声音（#0133）：Twilio 收发的是 8 kHz G.711 μ-law，会话和工作进程用的是 16 kHz 进、24 kHz 出的 PCM16（小端）。
// 在 hhd 这一层转，session、worker 都不动。
// - 上行 8k → 16k：线性插值（听写够用）
// - 下行 24k → 8k：先低通（63 阶加窗 sinc，截在 3.4 kHz：3 kHz 约 -1 dB，4 kHz 约 -27 dB，4.5 kHz 以上 -75 dB 左右）再三取一。
//   有状态：跨包接着算，包和包接缝处不出咔哒；不用三点平均（Fish 的音 4 kHz 以上能量不少，会折回电话带里成沙沙声）

const BIAS = 0x84;
const CLIP = 32635;

/** μ-law 一个字节 → 一个 16 位样本 */
export function mulawToLinear(u: number): number {
  const v = ~u & 0xff;
  const s = (((v & 0x0f) << 3) + BIAS) << ((v >> 4) & 7);
  return v & 0x80 ? BIAS - s : s - BIAS;
}

/** 一个 16 位样本 → μ-law 一个字节 */
export function linearToMulaw(sample: number): number {
  let s = Math.round(sample);
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1);
  return ~(sign | (exp << 4) | ((s >> (exp + 3)) & 0x0f)) & 0xff;
}

const DECODE = Int16Array.from({ length: 256 }, (_, u) => mulawToLinear(u));

/** μ-law 8 kHz → PCM16 16 kHz（线性插值；上一包最后一个样本接着用） */
export class MulawUp {
  private last = 0;

  push(mulaw: Buffer): Buffer {
    const out = Buffer.alloc(mulaw.length * 4);
    for (let i = 0; i < mulaw.length; i++) {
      const x = DECODE[mulaw[i]!]!;
      out.writeInt16LE((this.last + x) >> 1, i * 4);
      out.writeInt16LE(x, i * 4 + 2);
      this.last = x;
    }
    return out;
  }
}

/** 低通的系数：63 阶、Blackman 窗、截在 3.4 kHz（24 kHz 下），和为 1（review0133 ⑪：31 阶在 4–5 kHz 只压了 14–39 dB） */
const TAPS = (() => {
  const n = 63, fc = 3_400 / 24_000, mid = (n - 1) / 2;
  const t = Array.from({ length: n }, (_, i) => {
    const k = i - mid;
    const sinc = k === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * k) / (Math.PI * k);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (n - 1));
    return sinc * w;
  });
  const sum = t.reduce((a, b) => a + b, 0);
  return Float64Array.from(t, (v) => v / sum);
})();

/** PCM16 24 kHz → μ-law 8 kHz（低通、三取一）。切成怎样的小块喂，出来的都跟整段一次喂一样 */
export class MulawDown {
  private hist = new Float64Array(TAPS.length - 1);
  /** 下一个输出样本从拼起来的那段第几个开始 */
  private next = 0;
  /** 上一包剩下的半个样本（奇数字节） */
  private odd: Buffer | null = null;

  push(pcm: Buffer): Buffer {
    let b = pcm;
    if (this.odd) { b = Buffer.concat([this.odd, pcm]); this.odd = null; }
    if (b.length % 2) { this.odd = b.subarray(b.length - 1); b = b.subarray(0, b.length - 1); }
    const n = b.length / 2, h = this.hist.length;
    const x = new Float64Array(h + n);
    x.set(this.hist);
    for (let i = 0; i < n; i++) x[h + i] = b.readInt16LE(i * 2);
    const out: number[] = [];
    let i = this.next;
    for (; i + TAPS.length <= x.length; i += 3) {
      let acc = 0;
      for (let k = 0; k < TAPS.length; k++) acc += TAPS[k]! * x[i + k]!;
      out.push(linearToMulaw(acc));
    }
    this.hist = x.slice(x.length - h);
    this.next = i - (x.length - h);
    return Buffer.from(out);
  }

  reset(): void {
    this.hist.fill(0);
    this.next = 0;
    this.odd = null;
  }
}

/** μ-law 的静音 */
export const MULAW_SILENCE = 0xff;

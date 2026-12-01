// hhd 和语音工作进程（src/voice/voice_worker.py）之间的帧（#0099 第 2 步，计划 §3.2）：
// 4 字节内容长度 + 1 字节类型（0 JSON，1 上行音频，2 下行音频）+ 内容。下行音频的内容开头 4 字节是它配的那一段的编号。

export const FRAME = { json: 0, audioUp: 1, audioDown: 2 } as const;

/** 一帧最大 16 MB：超了就是流坏了 */
const MAX = 16 * 1024 * 1024;

function frame(type: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length, 0);
  head.writeUInt8(type, 4);
  return Buffer.concat([head, payload]);
}

export const encodeJson = (o: unknown): Buffer => frame(FRAME.json, Buffer.from(JSON.stringify(o), "utf8"));
export const encodeAudioUp = (pcm: Buffer): Buffer => frame(FRAME.audioUp, pcm);
export function encodeAudioDown(chunk: number, pcm: Buffer): Buffer {
  const id = Buffer.alloc(4);
  id.writeUInt32BE(chunk, 0);
  return frame(FRAME.audioDown, Buffer.concat([id, pcm]));
}
export const decodeAudioDown = (payload: Buffer): { chunk: number; pcm: Buffer } => ({ chunk: payload.readUInt32BE(0), pcm: payload.subarray(4) });

/** 把一截一截来的字节拼成帧 */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);

  push(data: Buffer): Array<{ type: number; payload: Buffer }> {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : Buffer.from(data);
    const out: Array<{ type: number; payload: Buffer }> = [];
    while (this.buf.length >= 5) {
      const n = this.buf.readUInt32BE(0);
      if (n > MAX) throw new Error(`voice frame too large: ${n} bytes`);
      if (this.buf.length < 5 + n) break;
      out.push({ type: this.buf.readUInt8(4), payload: this.buf.subarray(5, 5 + n) });
      this.buf = this.buf.subarray(5 + n);
    }
    return out;
  }
}

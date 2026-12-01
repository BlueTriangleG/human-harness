// The phone's sound (#0133): Twilio sends and takes 8 kHz G.711 μ-law; the call's session takes 16 kHz and gives 24 kHz
// PCM16. Decoding follows G.711 at its fixed points and every byte decodes and encodes back to itself; going up keeps the
// length right and a steady level steady; going down keeps a 1 kHz tone, cuts a 6 kHz one (no aliasing hiss), and gives the
// same bytes however the audio is cut into pieces.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MulawDown, MulawUp, linearToMulaw, mulawToLinear } from "../src/voice/mulaw.ts";

test("μ-law: G.711's fixed points, and every byte decodes and encodes back to itself (0x7F and 0xFF are both zero)", () => {
  assert.equal(mulawToLinear(0xff), 0);
  assert.equal(mulawToLinear(0x7f), 0);
  assert.equal(mulawToLinear(0x00), -32124);
  assert.equal(mulawToLinear(0x80), 32124);
  for (let u = 0; u < 256; u++) {
    if (u === 0x7f) { assert.equal(linearToMulaw(mulawToLinear(u)), 0xff); continue; }
    assert.equal(linearToMulaw(mulawToLinear(u)), u, `byte ${u}`);
  }
  assert.equal(linearToMulaw(40_000), 0x80, "clipped at the top");
  assert.equal(linearToMulaw(-40_000), 0x00, "clipped at the bottom");
});

const pcm = (samples: number[]): Buffer => { const b = Buffer.alloc(samples.length * 2); samples.forEach((s, i) => b.writeInt16LE(Math.round(s), i * 2)); return b; };
const tone = (hz: number, rate: number, n: number, amp = 8_000): number[] => Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));
const rms = (xs: number[]): number => Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length);
const decode = (b: Buffer): number[] => [...b].map(mulawToLinear);

test("μ-law up: 160 bytes (20 ms at 8 kHz) give 640 bytes (20 ms at 16 kHz), and a steady level stays", () => {
  const up = new MulawUp();
  const level = linearToMulaw(5_000);
  const first = up.push(Buffer.alloc(160, level));
  assert.equal(first.length, 640);
  const again = up.push(Buffer.alloc(160, level));
  const want = mulawToLinear(level);
  for (let i = 0; i < again.length; i += 2) assert.equal(again.readInt16LE(i), want);
});

test("μ-law down: 1 kHz keeps its level (within 1 dB) and 3 kHz nearly so; 4.5 kHz is cut by more than 40 dB and 6 kHz by more than 30", () => {
  const n = 24_000;   // a second
  const keep = decode(new MulawDown().push(pcm(tone(1_000, 24_000, n)))).slice(100);
  const cut = decode(new MulawDown().push(pcm(tone(6_000, 24_000, n)))).slice(100);
  assert.ok(Math.abs(keep.length - n / 3) <= 100 + 1, String(keep.length));
  const db = (x: number) => 20 * Math.log10(x / (8_000 / Math.SQRT2));
  assert.ok(Math.abs(db(rms(keep))) < 1, `1 kHz: ${db(rms(keep)).toFixed(2)} dB`);
  assert.ok(db(rms(cut)) < -30, `6 kHz: ${db(rms(cut)).toFixed(2)} dB`);
  // just above the phone band's 4 kHz edge (review0133 ⑪: 31 taps let it through at -26 dB and it folded back as hiss)
  const edge = decode(new MulawDown().push(pcm(tone(4_500, 24_000, n)))).slice(100);
  assert.ok(db(rms(edge)) < -40, `4.5 kHz: ${db(rms(edge)).toFixed(2)} dB`);
  const top = decode(new MulawDown().push(pcm(tone(3_000, 24_000, n)))).slice(100);
  assert.ok(db(rms(top)) > -3, `3 kHz kept: ${db(rms(top)).toFixed(2)} dB`);
});

test("μ-law down: the same bytes whether the audio comes at once or in odd pieces (odd byte counts too)", () => {
  const all = pcm(tone(440, 24_000, 4_801).map((x, i) => x + (i % 7) * 300));
  const once = new MulawDown().push(all);
  const d = new MulawDown();
  const parts: Buffer[] = [];
  let at = 0;
  for (const size of [1, 3, 960, 7, 1_919, 2, 333]) { parts.push(d.push(all.subarray(at, at + size))); at += size; }
  while (at < all.length) { parts.push(d.push(all.subarray(at, at + 777))); at += 777; }
  assert.deepEqual(Buffer.concat(parts), once);
  assert.equal(once.length, Math.ceil(all.length / 2 / 3), "a third as many samples, none lost at the start");
});

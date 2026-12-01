// What of her words goes to the voice (#0152): the same words with the emoji taken out. A voice reads an emoji as a sound of its
// own (Fish made about a third of a second of something of a crying-face one), and a spoken sentence has no use for it. Only the
// voice's path is cut this way: the page, central and the log keep her words as she said them.
// Pictographs with their joiners, variation selectors, skin tones, regional indicators (flags) and the keycap mark; a keycap's digit stays.
const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]/gu;

export function speakable(text: string): string {
  return text.replace(EMOJI, "").replace(/[ \t]{2,}/g, " ").trim();
}

// What the phone line says out loud passes this filter first (#0099). The rule (rowan: 「说话错点没事」): let a slip
// through rather than cut speech. Only what is surely not speech is cut, where it stands: links, tags, JSON, tool names
// (with their clause), BV ids, the number after 单号/编号, stage-direction words in brackets, a reply label. Its analysis
// of the call is cut only on one of the model's own sentences, anchored at the very start: 「这是一个语音电话场景」 /
// "This is a voice call scene" (「用户在问」 went too, round 4: rowan speaks of his own users). The rest is the speech
// region's role text's job; a slip is accepted (Lan, after review0099a rounds 3 and 4). Numbers are never turned into dates or times unless they plainly are one.
// Every wrong cut review0099a found in three rounds is here, and must read as it is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { speechFilter } from "../src/speech/filter.ts";
import { setLang } from "../src/lang/index.ts";
import { TEST_LANG, TEST_NAMES } from "./names.ts";

const say = (raw: string, maxChars = 120) => speechFilter(raw, { maxChars });
const same = (raw: string) => assert.equal(say(raw).text, raw, raw);

test("speech filter: nothing that is speech is cut — every wrong cut of three review rounds reads as it is", () => {
  for (const s of [
    // round 4
    "用户在问能不能退款，你看呢", "The user is asking for a refund, what do you think", "（1）号线坐到底",
    // round 3
    "用户说这个好用 我也试了",
    "她说她不开心 所以我去安慰她了", "他问我地址 所以我查了一下地图", "对方要发票 所以我就查了一下订单", "他找我帮忙 所以我先回复他了",
    "她在问你 所以我回复她说你在忙", "对方在聊这个 所以我就搜了一下", "主人说今天不吃 所以我回复了外卖小哥",
    "我应该安慰一下她 她刚分手", "我应该安慰他吗 你觉得", "我需要调用一下存款 买房",
    "这是一个很温馨的场景", "这是一个很尴尬的情境", "你这是一个场景题吗", "这是一段很长的对话 我都听累了", "这是一个跟老板的对话 我得准备",
    "B站 用户在骂这个更新", "你家 主人在吗", "很多 用户说这个好用", "用户希望便宜点 这很正常",
    "Let me call you later 我先忙", "I'll call you tomorrow 好不好", "I should call my mom 我得给我妈打电话",
    "she said yes 她答应了", "they said no 他们拒绝了", "He is tired 他累了", "They want more",
    "User manual 在哪", "User Guide 第三页说了", "the user experience 太差了", "我刚看了 she is asking for it 那个梗",
    "比分 3-1 那次赢得真爽", "上次 2-1 那次", "12-3 那次输惨了", "4-6 那次加时赛",
    // round 2
    "这是一个电话诈骗 你别信", "这是一个电话诈骗，你别信", "这是一个诈骗电话，别接，挂了吧",
    "他说要来 所以我在等他", "他找我借钱 所以我没理", "对方在问价格，所以我报了个价",
    "七、八个人吧", "三、五天就好", "十、二十块钱", "明天（周三）见", "买那个（PS5）吧", "你回复要快点", "你回答要诚实哦",
    "我在看 The Last of Us", "I Will Always Love You 真好听", "用 ASP.NET 写的", "我的QQ是12345678",
    // round 1
    "这是一个好问题", "对方说他不来了", "这个用户体验不好", "我得用一下厕所", "我得先回复他一下", "你用工具撬一下就开了",
    "我工资15000", "这车跑了12000公里", "明早7点", "3刀", "第6集", "Grand Theft Auto V 真好玩",
    "哈哈 GTA 里被追十条街也太惨了", "是 PS5 呀 OK 吧",
    // ours
    "这是一个很麻烦的情况", "好 我先去查一下", "1、先吃饭", "一、先吃饭", "I think so too", "好啊 see you tomorrow", "Okay let me see 嗯",
    "（笑死）", "（含运费）", "（原话）", "（思考一下）", "单号就是 SF12345678", "第 123456 号订单", "我编号 007",
    "QQ 12345678", "12000 步", "1.2.3", "3:45",
  ]) same(s);
});

test("speech filter: its analysis goes only on its own one sentence at the very start", () => {
  assert.equal(say("这是一个语音电话场景，他说累了。哎 怎么累成这样").text, "他说累了。哎 怎么累成这样", "only the phrase; the rest is a slip, accepted");
  same("用户在问明天的天气，我需要交给后面去查。好 我去看看");   // round 4: a slip rather than a wrong cut
  same("好 这是一个语音电话场景吗");   // not at the start
});

test("speech filter: tool names go with their clause; tags go with what is inside them; JSON is cut out", () => {
  assert.equal(say("我直接用 hand_off 交给后面去查。好 我去看看").text, "好 我去看看");
  assert.equal(say('{"what":"查天气"} 好').text, "好");
  assert.equal(say("<thinking>想想</thinking>嗯").text, "嗯");
});

test("speech filter: links, BV ids and the number after 单号 are cut out where they stand; the rest is read", () => {
  assert.equal(say("好 我去弄 链接我发你 https://b23.tv/x").text, "好 我去弄 链接我发你");
  assert.equal(say("发了 链接是 https://www.bilibili.com/video/BV1xx411c7mD 你看看").text, "发了 链接是 你看看");
  assert.equal(say("发了。BV1xx411c7mD 就是那个。数据还没看").text, "发了。就是那个。数据还没看");
  assert.equal(say("去 www.example.com 看。好").text, "去 看。好");
  assert.equal(say("明早7点叫你 单号是 88421337").text, "明早7点叫你 单号是");
  assert.equal(say("订单号：SF1234567890 明天到").text, "订单号：明天到");
});

test("speech filter: stage-direction words in brackets or stars go; other brackets stay", () => {
  assert.equal(say("(笑) 哎呀").text, "哎呀");
  assert.equal(say("*叹气* 好吧").text, "好吧");
  assert.equal(say("（叹气）好吧").text, "好吧");
  assert.equal(say("【思考中】嗯").text, "嗯");
  assert.equal(say("（内心：他好像有点累，我得轻一点）嗯 我在").text, "嗯 我在");
});

test("speech filter: a reply label at the head of a line goes", () => {
  assert.equal(say("回复：好的 我去弄").text, "好的 我去弄");
});

test("speech filter: list marks that are surely marks go (1. or （1） with a space after, （1） on two lines, - * #); a number before 、 is read", () => {
  assert.equal(say("1. 先吃饭\n- **再睡觉**").text, "先吃饭\n再睡觉");
  assert.equal(say("（1） 先吃饭").text, "先吃饭");
  assert.equal(say("（1）先吃饭\n（2）再睡觉").text, "先吃饭\n再睡觉");
  same("（1）号线坐到底");
  same("1.5倍速看的");
});

test("speech filter: numbers are never made into dates or times unless they plainly are one", () => {
  for (const s of ["买1-2个就行", "我10-20分钟到", "比分3-1", "7/8的人", "这局打了21:19 险胜"]) same(s);
  assert.equal(say("21:00 发的").text, "21点 发的");
  assert.equal(say("明早 8:30 叫你").text, "明早 8点半 叫你");
  assert.equal(say("11-19 那天发的").text, "11月19号 那天发的");
  assert.equal(say("2026-11-19 发的").text, "11月19号 发的");
});

test("speech filter: everything dropped gives empty text (the line fills in a short word)", () => {
  const r = say("这是一个语音电话场景 https://x.com/a");
  assert.equal(r.text, "");
  assert.ok(r.dropped.length >= 1);
});

test("speech filter: over maxChars it is cut at the last sentence end that fits, never inside a character", () => {
  assert.equal(say("今天挺好的。我刚把那个视频的封面换了。然后还看了半集番。", 20).text, "今天挺好的。我刚把那个视频的封面换了。");
  assert.equal(say("😂😂😂😂😂😂", 5).text, "😂😂😂😂😂");
});

test("speech filter: the English pack cuts only its own one sentence at the start, keeps speech, spacing and numbers", () => {
  setLang("en");
  try {
    assert.equal(say("This is a voice call scene. Sure, I'll check it.").text, "Sure, I'll check it.");
    for (const s of [
      "The user is asking about the weather. Sure, I'll check it.", "This is a phone call scene from the movie.",
      "She is asking for you so I told her to wait.", "She is asking about dinner so I'll call the restaurant.",
      "I should call my mom tonight.", "I need to call the bank first.", "This is a nice scene in the movie.",
      "Let me think. Sure.", "It takes 2-3 days.", "Done at 21:00 on 11-19.", "See you Wednesday (the 3rd).",
    ]) same(s);
    assert.equal(say("Order number ABC12345 arrived.").text, "Order number arrived.");
    same("The order number is on the box.");
    assert.equal(say("(laughs) Oh no").text, "Oh no");
  } finally { setLang(TEST_LANG, TEST_NAMES); }
});

test("speech filter: a link stops at a Chinese character or punctuation; what follows it is read (review0099a on 2a)", () => {
  assert.equal(say("链接 https://b23.tv/abc，你看下").text, "链接，你看下");
  assert.equal(say("去 https://example.com/a看看").text, "去 看看");
});

test("speech filter: a narrating label before the reply (「电话里说：」「对他说：」) is cut, the reply stays (lab 11-21, Haiku)", () => {
  assert.equal(say("电话里说：八点开会，记下了。").text, "八点开会，记下了。");
  assert.equal(say("对他说：好，我去查").text, "好，我去查");
  assert.equal(say("电话里说不清，我晚点发你。").text, "电话里说不清，我晚点发你。", "no colon: an ordinary line");
});

// #0140 (central seq 202550, 11-28 21:55): Haiku copied the label of its recall 「（电话里跟 X 说）」 and the hint 「一两句口语」
// to the head of what it said. A bracket block at the very head goes (only the brackets; the words after it are said); in the
// middle only one that reads as a stage note goes; any other bracket stays (Lan: rather cut too little)
test("speech filter (#0140): a bracket block at the head goes, the words after it are said", () => {
  assert.equal(say("（电话里，一两句口语） 嗯 我这边线接好了 你刚说 same 是说什么 我这头有点回声").text, "嗯 我这边线接好了 你刚说 same 是说什么 我这头有点回声");
  assert.equal(say("(笑) 好啊").text, "好啊");
  assert.equal(say("  （电话里跟 gavin 说）好 我在").text, "好 我在");
  assert.equal(say("（轻声）（停顿）嗯 你说").text, "嗯 你说");
});

test("speech filter (#0140): a stage note in the middle goes; any other bracket in the middle stays; a list number at the head stays", () => {
  assert.equal(say("嗯（语气放轻）我知道了").text, "嗯 我知道了");
  assert.equal(say("好啊（笑着）那就这样").text, "好啊 那就这样");
  for (const s of ["那期（三只松鼠）我写完了", "明天（周三）见", "买那个（PS5）吧", "（1）号线坐到底", "（笑死）", "（含运费）", "（思考一下）"]) same(s);
});

test("speech filter (#0140): a line that is only a stage note in brackets is not said", () => {
  assert.equal(say("（电话里，一两句口语）").text, "");
  assert.equal(say(" (电话里跟他说) ").text, "");
});

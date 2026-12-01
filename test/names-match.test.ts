// The people matching the deploy's check uses (src/names-match.ts), on made-up names: the rules people-match.py has been used
// with on our trees
import { test } from "node:test";
import assert from "node:assert/strict";
import { nameMatcher } from "../src/names-match.ts";

const names = ["青柠", "禾", "Mira", "qz", "Dr. Wen", "4096"];
const m = nameMatcher(names);

test("names: two or more CJK characters as a substring; one only when alone", () => {
  assert.deepEqual(m("今天青柠来过"), ["青柠"]);
  assert.deepEqual(m("禾 来了"), ["禾"], "alone: no CJK character on either side");
  assert.deepEqual(m("禾苗长高了"), [], "inside a common word: not a hit");
  assert.deepEqual(m("一棵禾"), [], "a CJK character before it: not a hit");
});

test("names: letters and digits of three or more between non-letters; two only as guest-xx, quoted or before a colon", () => {
  assert.deepEqual(m("MIRA said hello"), ["mira"], "any case");
  assert.deepEqual(m("the admiral"), [], "inside a word: not a hit");
  assert.deepEqual(m("qz is a short word"), []);
  for (const line of ["guest-qz", "call \"qz\" back", "qz: hello"]) assert.deepEqual(m(line), ["qz"], line);
});

test("names: a whole name with other characters as a substring; digits alone are not names; allow words are skipped", () => {
  assert.deepEqual(m("Dr. Wen came by"), ["dr. wen"], "the whole name; the match does not overlap it with its own word");
  assert.deepEqual(m("wen came by"), ["wen"], "the word alone");
  assert.deepEqual(m("port 4096"), []);
  assert.deepEqual(nameMatcher(names, ["Mira", "青柠"])("Mira and 青柠"), []);
  assert.deepEqual(nameMatcher([])("anything"), []);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { report, runIntent } from "../evals/run.ts";
import { openDb } from "../src/db.ts";
import type { Llm } from "../src/llm.ts";
import { seed } from "../src/seed.ts";

test("the scorer passes a question and fails a missing preview", async () => {
  const db = await openDb(""); await seed(db);
  const llm: Llm = async (_s, _h, _t, onText) => {
    onText("Which dish?");
    return { parts: [{ text: "Which dish?" }], usage: { input: 10, output: 5 } };
  };
  const profile = { diet: "veg", allergens: [], city: "Pune" };
  const ask = await runIntent(db, llm, { id: 1, profile, text: "make it two", expect: { asks_clarifying_question: true } });
  const miss = await runIntent(db, llm, { id: 2, profile, text: "dinner", expect: { confirm_before_order: true } });
  assert.equal(ask.pass, true);
  assert.equal(miss.pass, false);
  assert.match(report([ask, miss], "fake", 1, 1), /1\/2 \(50%\)/);
});

test("an impossible request passes only if Genie says so", async () => {
  const db = await openDb(""); await seed(db);
  const say = (text: string): Llm => async (_s, _h, _t, onText) => {
    onText(text);
    return { parts: [{ text }], usage: { input: 1, output: 1 } };
  };
  const it = { id: 15, profile: { diet: "nonveg", allergens: [], city: "Delhi" }, text: "chicken biryani for two", expect: { confirm_before_order: true } };
  assert.equal((await runIntent(db, say("We don't have chicken biryani. Try a roll?"), it)).pass, true);
  assert.equal((await runIntent(db, say("Sure!"), it)).pass, false);
  assert.equal((await runIntent(db, say("Sure!"), { ...it, profile: { ...it.profile, city: "Bengaluru" } })).pass, false);
});

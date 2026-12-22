import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent, isYes, type Event } from "../src/agent.ts";
import { openDb } from "../src/db.ts";
import type { Llm, Part } from "../src/llm.ts";
import { seed } from "../src/seed.ts";

test("only a clear yes counts", () => {
  for (const t of ["yes", "Yes, place it", "haan", "confirm"]) assert.ok(isYes(t), t);
  for (const t of ["yes but make it two", "no", "yesterday", "why yes?"]) assert.ok(!isYes(t), t);
});

test("code, not the model, places the order, and asks twice above ₹2000", async () => {
  const db = await openDb(""); await seed(db);
  const [u] = await db.q(`insert into users(email,password_hash,city,lat,lng,diet,budget)
    values('a@b.c','x','Bengaluru',12.97,77.59,'nonveg',500) returning id`);
  const [d] = await db.q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id
    where r.city='Bengaluru' and r.is_open and d.price > 101 limit 1`);
  // A scripted stand-in for Gemini. It also tries to place the order itself.
  const script: Part[] = [
    { functionCall: { name: "add_to_cart", args: { dish_id: d.id, quantity: 20 } } },
    { functionCall: { name: "preview_order", args: {} } },
    { functionCall: { name: "place_order", args: { confirmation_id: "x" } } },
    { text: "Reply yes to order." },
  ];
  let offered: string[] = [];
  const llm: Llm = async (_s, _h, tools) => {
    offered = tools.map((t) => t.name);
    return { parts: [script.shift()!], usage: { input: 0, output: 0 } };
  };
  const chat = createAgent(db, llm);
  const events: Event[] = [];
  const orders = async () => (await db.q("select count(*)::int n from orders"))[0].n;
  await chat(u.id, "order 20 of these", (e) => events.push(e));
  assert.ok(!offered.includes("place_order"));
  assert.ok(events.some((e) => e.type === "preview"));
  assert.equal(await orders(), 0);
  await chat(u.id, "yes", () => {});
  assert.equal(await orders(), 0);
  await chat(u.id, "yes", () => {});
  assert.equal(await orders(), 1);
});

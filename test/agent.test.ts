import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent, isVague, isYes, type Event } from "../src/agent.ts";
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

test("vague requests get a question, specific ones do not", () => {
  for (const t of ["something nice", "Order me something good", "anything"]) assert.ok(isVague(t), t);
  for (const t of ["something spicy under 300", "get me a light jain lunch", "something nice with paneer"]) assert.ok(!isVague(t), t);
});

test("Genie is told the user's latest order id, so 'track my order' needs no id", async () => {
  const db = await openDb(""); await seed(db);
  const [u] = await db.q(`insert into users(email,password_hash,city,lat,lng,diet,budget)
    values('t@b.c','x','Pune',18.5,73.9,'nonveg',500) returning id`);
  const [d] = await db.q("select d.id, d.restaurant_id from dishes d join restaurants r on r.id=d.restaurant_id where r.is_open limit 1");
  const without: string[] = [], withOrder: string[] = [];
  const spy = (into: string[]): Llm => async (system) => { into.push(system); return { parts: [{ text: "ok" }], usage: { input: 0, output: 0 } }; };
  await createAgent(db, spy(without))(u.id, "where is my order", () => {});
  await db.q("insert into orders(id,user_id,restaurant_id,items,total,eta_mins) values('ord_test1',$1,$2,'[]',100,20)", [u.id, d.restaurant_id]);
  await createAgent(db, spy(withOrder))(u.id, "where is my order", () => {});
  assert.match(without[0], /no orders yet/);
  assert.match(withOrder[0], /ord_test1/);
});

test("Hinglish: yes, vague requests and language detection", async () => {
  const { isHinglish } = await import("../src/agent.ts");
  for (const t of ["haan", "haan ji", "Haan kar do", "theek hai", "order kar do", "हाँ"]) assert.ok(isYes(t), t);
  for (const t of ["nahi", "haan lekin do kar do", "haan but add a coke", "kal"]) assert.ok(!isYes(t), t);
  for (const t of ["kuch acha", "bhai kuch bhi", "mujhe kuch chahiye", "kuch khane ko do"]) assert.ok(isVague(t), t);
  for (const t of ["kuch teekha paneer wala", "kuch spicy paneer"]) assert.ok(!isVague(t), t);
  assert.ok(isHinglish("mujhe kuch teekha chahiye") && isHinglish("bina mungfali ke"));
  assert.ok(!isHinglish("order something spicy under 300"));
});

test("Genie can look up the user's usual order, and gets today's availability with it", async () => {
  const db = await openDb(""); await seed(db);
  const [u] = await db.q(`insert into users(email,password_hash,city,lat,lng,diet,budget)
    values('u@b.c','x','Pune',18.5,73.9,'nonveg',500) returning id`);
  const [d] = await db.q("select d.id, d.name, d.restaurant_id from dishes d join restaurants r on r.id=d.restaurant_id where r.is_open limit 1");
  await db.q("insert into orders(id,user_id,restaurant_id,items,total,eta_mins) values('ord_u1',$1,$2,$3,100,20)",
    [u.id, d.restaurant_id, JSON.stringify([{ dish_id: d.id, name: d.name, qty: 3, unit_price: 50 }])]);
  let offered: string[] = [];
  let answer: any = null;
  let step = 0;
  const llm: Llm = async (_s, history, tools) => {
    offered = tools.map((t) => t.name);
    if (step++ === 0) return { parts: [{ functionCall: { name: "get_usual_order", args: {} } }], usage: { input: 0, output: 0 } };
    answer = history.at(-1)!.parts[0].functionResponse.response;
    return { parts: [{ text: "ok" }], usage: { input: 0, output: 0 } };
  };
  await createAgent(db, llm)(u.id, "order my usual", () => {});
  assert.ok(offered.includes("get_usual_order") && !offered.includes("place_order"));
  assert.equal(answer.found, true);
  assert.equal(answer.dish_id, d.id);
  assert.equal(answer.quantity, 3);
  assert.equal(answer.available, true);
});

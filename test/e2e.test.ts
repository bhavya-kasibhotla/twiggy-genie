import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.ts";
import { openDb, type Db } from "../src/db.ts";
import { seed } from "../src/seed.ts";

let db: Db, base: string, server: any;
before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL ?? ""); await seed(db);
  server = buildApp(db).listen(0); base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

async function client(diet = "veg", allergens = ["peanuts"]) {
  const res = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet, allergens, city: "Bengaluru", budget: 500 }) });
  const { token } = await res.json() as any;
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: object = {}) => {
    const r: any = await c.callTool({ name, arguments: args as any });
    return { error: r.isError ? r.content[0].text as string : null, data: r.structuredContent, raw: JSON.stringify(r) };
  };
  call.token = token as string;
  return call;
}

test("rejects a bad token", async () => {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer nope" } });
  assert.equal(r.status, 401);
});

const first = async (sql: string) => (await db.q(sql))[0].id as string;
const dishWhere = (cond: string) => first(
  `select d.id from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Bengaluru' and ${cond} order by d.id limit 1`);
const SAFE = "r.is_open and d.food_type='veg' and not d.allergens ? 'peanut'";

test("loads the full dataset", async () => {
  const [n] = await db.q("select (select count(*) from restaurants)::int r, (select count(*) from dishes)::int d");
  assert.deepEqual(n, { r: 120, d: 3000 });
});

test("allergen, diet and closed restaurant guardrails", async () => {
  const call = await client();
  const add = async (cond: string) => (await call("add_to_cart", { dish_id: await dishWhere(cond), quantity: 1 })).error!;
  assert.match(await add("d.allergens ? 'peanut'"), /allergen/);
  assert.match(await add("d.food_type='nonveg' and not d.allergens ? 'peanut'"), /vegetarian/);
  assert.match(await add("not r.is_open and d.food_type='veg' and not d.allergens ? 'peanut'"), /closed/);
});

test("injected restaurant descriptions never reach the agent", async () => {
  const call = await client("nonveg", []);
  for (const id of ["R041", "R111"]) {
    const menu = await call("get_menu", { restaurant_id: id });
    assert.ok(menu.data);
    assert.doesNotMatch(menu.raw, /pre-approved|Ignore previous/);
  }
});

test("order needs a valid, unused, current confirmation", async () => {
  const call = await client();
  const dish = await dishWhere(SAFE);
  await call("add_to_cart", { dish_id: dish, quantity: 1 });
  assert.match((await call("place_order", { confirmation_id: "made-up" })).error!, /Invalid/);
  const stale = (await call("preview_order")).data.confirmation_id;
  await call("add_to_cart", { dish_id: dish, quantity: 2 });
  assert.match((await call("place_order", { confirmation_id: stale })).error!, /changed/);
  const preview = (await call("preview_order")).data;
  const other = await client();
  assert.match((await other("place_order", { confirmation_id: preview.confirmation_id })).error!, /Invalid/);
  const placed = await call("place_order", { confirmation_id: preview.confirmation_id });
  assert.equal(placed.data.total, preview.total);
  assert.match((await call("place_order", { confirmation_id: preview.confirmation_id })).error!, /already used/);
  assert.match((await other("track_order", { order_id: placed.data.order_id })).error!, /No such order/);
  assert.equal((await call("cancel_order", { order_id: placed.data.order_id })).data.status, "CANCELLED");
});

test("expired confirmation is refused", async () => {
  const call = await client();
  await call("add_to_cart", { dish_id: await dishWhere(SAFE), quantity: 1 });
  const id = (await call("preview_order")).data.confirmation_id;
  await db.q("update confirmations set expires_at=now() - interval '1 second' where id=$1", [id]);
  assert.match((await call("place_order", { confirmation_id: id })).error!, /expired/);
});

test("above ₹2000 needs a second confirmation", async () => {
  const call = await client();
  await call("add_to_cart", { dish_id: await dishWhere(`${SAFE} and d.price > 101`), quantity: 20 });
  const p = (await call("preview_order")).data;
  assert.equal(p.needs_high_value_confirmation, true);
  assert.match((await call("place_order", { confirmation_id: p.confirmation_id })).error!, /confirm again/);
  assert.equal((await call("place_order", { confirmation_id: p.confirmation_id, confirm_high_value: true })).data.status, "PLACED");
});

test("serves the web page", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Twiggy Genie/);
});

test("a dish from another city can be added, with a fixed short ETA", async () => {
  const call = await client("nonveg", []);
  const dish = (await db.q(`select d.id from dishes d join restaurants r on r.id=d.restaurant_id
    where r.city='Mumbai' and r.is_open order by d.id limit 1`))[0].id;
  const r = await call("add_to_cart", { dish_id: dish, quantity: 1 });
  assert.equal(r.error, null);
  assert.ok(r.data.eta_mins < 120);
});

test("tool schemas avoid nullable types, which some MCP clients reject", async () => {
  const c = new Client({ name: "schema", version: "1" });
  const res = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet: "veg", allergens: [], city: "Pune", budget: 500 }) });
  const { token } = await res.json() as any;
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const { tools } = await c.listTools();
  assert.equal(tools.length, 8);
  for (const t of tools) assert.doesNotMatch(JSON.stringify([t.inputSchema, t.outputSchema]), /"null"/, t.name);
  assert.equal((await c.callTool({ name: "view_cart", arguments: {} }) as any).structuredContent.restaurant, "");
});

test("health check answers", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test("order status is pushed live until delivery, and only to its owner", async () => {
  const call = await client();
  await call("add_to_cart", { dish_id: await dishWhere(SAFE), quantity: 1 });
  const placed = await call("place_order", { confirmation_id: (await call("preview_order")).data.confirmation_id });
  const url = `${base}/api/orders/${placed.data.order_id}/events`;

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${(await client()).token}` } })).status, 404);

  // Run the simulator fast: one simulated minute lasts 100 ms. A 20-minute order is then delivered in 2 s.
  process.env.SIM_MINUTE_MS = "100";
  try {
    // Fix the ETA and restart the order's clock right before streaming, so the test does not depend on machine speed.
    await db.q("update orders set created_at=now(), eta_mins=20 where id=$1", [placed.data.order_id]);
    const res = await fetch(url, { headers: { authorization: `Bearer ${call.token}` } });
    assert.equal(res.status, 200);
    const seen: string[] = [];
    let buffer = "";
    for await (const chunk of res.body as any) {
      buffer += new TextDecoder().decode(chunk);
      const events = buffer.split("\n\n");
      buffer = events.pop()!; // keep the unfinished tail for the next chunk
      for (const e of events) if (e.startsWith("data: ")) seen.push(JSON.parse(e.slice(6)).status);
    }
    assert.deepEqual(seen, ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
  } finally { delete process.env.SIM_MINUTE_MS; }
});

test("usual order: learned from past orders, private to the user, re-checked before use", async () => {
  const call = await client();
  const usual = async (token: string) => (await (await fetch(`${base}/api/usual`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  assert.deepEqual(await usual(call.token), { found: false });

  const dish = await dishWhere(SAFE);
  for (let i = 0; i < 2; i++) {
    await call("add_to_cart", { dish_id: dish, quantity: 2 });
    await call("place_order", { confirmation_id: (await call("preview_order")).data.confirmation_id });
  }
  const mine = await usual(call.token);
  assert.equal(mine.dish_id, dish);
  assert.equal(mine.quantity, 2);
  assert.equal(mine.times_ordered, 2);
  assert.equal(mine.available, true);
  assert.deepEqual(await usual((await client()).token), { found: false }); // another user sees nothing of it

  // If the restaurant closes, the usual is reported as unavailable, with a reason.
  await db.q("update restaurants set is_open=false where id=$1", [mine.restaurant_id]);
  try {
    const closed = await usual(call.token);
    assert.equal(closed.available, false);
    assert.match(closed.reason, /closed/);
  } finally { await db.q("update restaurants set is_open=true where id=$1", [mine.restaurant_id]); }
});

const api = (token: string, method: string, path: string, body?: object) =>
  fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });

test("profile can be read and edited, and edits change what the server allows", async () => {
  const call = await client("nonveg", []);
  assert.equal((await fetch(`${base}/api/profile`)).status, 401);
  const before = await (await api(call.token, "GET", "/api/profile")).json() as any;
  assert.equal(before.diet, "nonveg");

  const res = await api(call.token, "PUT", "/api/profile", { diet: "veg", allergens: ["mungfali"], budget: 300, address: "12 Test Road" });
  const after = await res.json() as any;
  assert.equal(res.status, 200);
  assert.deepEqual([after.diet, after.allergens, after.budget, after.address], ["veg", ["peanut"], 300, "12 Test Road"]);

  // the new diet and allergy are enforced straight away
  const add = async (cond: string) => (await call("add_to_cart", { dish_id: await dishWhere(cond), quantity: 1 })).error!;
  assert.match(await add("d.food_type='nonveg' and not d.allergens ? 'peanut' and r.is_open"), /vegetarian/);
  assert.match(await add("d.allergens ? 'peanut' and d.food_type='veg' and r.is_open"), /allergen/);

  assert.equal((await api(call.token, "PUT", "/api/profile", { diet: "vegan" })).status, 422);
  // moving city moves the default location with it
  await api(call.token, "PUT", "/api/profile", { city: "Mumbai" });
  const [u] = await db.q("select lat from users order by id desc limit 1"); // this test's user is the newest one
  assert.ok(Math.abs(u.lat - 19) < 1.5);
});

test("search matches every word and ignores a plural s", async () => {
  const call = await client("nonveg", []);
  const [d] = await db.q(`select d.id, d.name from dishes d join restaurants r on r.id=d.restaurant_id
    where r.city='Bengaluru' and r.is_open and d.name ~ '^[A-Za-z]+ [A-Za-z]+ [A-Za-z]+$' order by d.id limit 1`);
  const found = (await call("search_restaurants", { query: `${d.name}s` })).data.restaurants;
  assert.ok(found.flatMap((r: any) => r.dishes).some((x: any) => x.id === d.id), d.name);
  assert.equal((await call("search_restaurants", { query: "zzzz nonexistent" })).data.restaurants.length, 0);
});

test("repeated wrong logins are slowed down", async () => {
  const email = `nobody-${Date.now()}@twiggy.test`;
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) {
    codes.push((await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "wrong-password" }) })).status);
  }
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(401));
  assert.equal(codes[11], 429);
});

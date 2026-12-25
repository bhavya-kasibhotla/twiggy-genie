import express from "express";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { Db } from "./db.ts";
import { checkPassword, hashPassword, issueToken, userFromHeader } from "./auth.ts";
import { buildMcp } from "./mcp.ts";
import { createAgent } from "./agent.ts";
import { gemini, type Llm } from "./llm.ts";
import * as shop from "./service.ts";
import { normalizeAllergen } from "./rules.ts";
import { rateLimit } from "./limit.ts";

const profile = z.object({
  diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
  allergens: z.array(z.string()).default([]),
  city: z.string().min(1),
  budget: z.number().int().positive().default(500),
});
const signup = profile.extend({
  email: z.string().email(), password: z.string().min(8), address: z.string().default(""),
  lat: z.number().optional(), lng: z.number().optional(),
});

export function buildApp(db: Db, llm: Llm = gemini) {
  const app = express();
  app.set("trust proxy", 1); // behind Render's proxy, so req.ip is the real client
  app.use(express.json({ limit: "100kb" }));
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));
  const chat = createAgent(db, llm);

  async function createUser(u: z.infer<typeof signup>) {
    // Without coordinates, assume the middle of the city so ETAs stay realistic.
    const [mid] = await db.q("select avg(lat) lat, avg(lng) lng from restaurants where lower(city)=lower($1)", [u.city]);
    const [row] = await db.q(
      `insert into users(email,password_hash,address,city,lat,lng,diet,allergens,budget)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict(email) do nothing returning id`,
      [u.email.toLowerCase(), hashPassword(u.password), u.address, u.city, u.lat ?? mid.lat, u.lng ?? mid.lng,
       u.diet, JSON.stringify(u.allergens.map(normalizeAllergen)), u.budget]);
    return row?.id as number | undefined;
  }

  // Slow down password guessing and bulk signups. The test-token and MCP endpoints are deliberately not limited.
  const perIp = (req: express.Request) => req.ip ?? "unknown";
  app.use("/api/login", rateLimit(10, 60_000, perIp));
  app.use("/api/signup", rateLimit(20, 60_000, perIp));
  // Chat spends paid or quota-limited model calls, so each user gets a fair share.
  app.use("/api/chat", rateLimit(20, 60_000, (req) => req.headers.authorization ?? perIp(req)));

  app.post("/api/signup", async (req, res) => {
    const body = signup.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues });
    const id = await createUser(body.data);
    if (!id) return void res.status(409).json({ error: "Email already registered" });
    res.status(201).json({ token: await issueToken(db, id) });
  });

  app.post("/api/login", async (req, res) => {
    const { email = "", password = "" } = req.body ?? {};
    const [u] = await db.q("select id,password_hash from users where email=$1", [String(email).toLowerCase()]);
    if (!u || !checkPassword(String(password), u.password_hash)) return void res.status(401).json({ error: "Wrong email or password" });
    res.json({ token: await issueToken(db, u.id) });
  });

  // Cheap liveness check for uptime pingers; also proves the database answers.
  app.get("/health", async (_req, res) => {
    try { await db.q("select 1"); res.json({ ok: true }); }
    catch { res.status(503).json({ ok: false }); }
  });

  // Required by the contest tests: creates a fresh, throwaway user.
  app.post("/api/eval/token", async (req, res) => {
    const body = profile.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues });
    const tag = randomBytes(8).toString("hex");
    const id = await createUser({ ...body.data, email: `eval-${tag}@twiggy.test`, password: randomBytes(16).toString("hex"), address: "Eval address" });
    res.json({ token: await issueToken(db, id!) });
  });

  // Commerce REST API (same service layer as the MCP tools).
  const authed = (run: (userId: number, req: express.Request) => Promise<unknown>) =>
    async (req: express.Request, res: express.Response) => {
      const userId = await userFromHeader(db, req.headers.authorization);
      if (!userId) return void res.status(401).json({ error: "Please log in" });
      try { res.json(await run(userId, req)); }
      catch (e) {
        if (!(e instanceof shop.Refusal)) console.error(e);
        res.status(e instanceof shop.Refusal ? 422 : 500).json({ error: e instanceof shop.Refusal ? e.message : "Internal error" });
      }
    };
  const filters = z.object({
    query: z.string(), cuisine: z.string(), veg_only: z.stringbool(), max_price: z.coerce.number(),
    min_rating: z.coerce.number(), max_eta_mins: z.coerce.number(), min_spice: z.coerce.number(),
  }).partial();
  const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
    const r = schema.safeParse(value ?? {});
    if (!r.success) throw new shop.Refusal("Invalid input.");
    return r.data;
  };
  const id = (req: express.Request) => String(req.params.id);
  app.get("/api/restaurants", authed((u, req) => shop.searchRestaurants(db, u, parse(filters, req.query))));
  app.get("/api/restaurants/:id/menu", authed((u, req) => shop.getMenu(db, u, id(req))));
  const profilePatch = z.object({
    address: z.string().max(300), city: z.string().min(1).max(60), diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]),
    allergens: z.array(z.string().max(40)).max(20), budget: z.number().int().positive().max(100000),
  }).partial();
  const readProfile = async (userId: number) =>
    (await db.q("select email, address, city, diet, allergens, budget from users where id=$1", [userId]))[0];
  app.get("/api/profile", authed((u) => readProfile(u)));
  app.put("/api/profile", authed(async (u, req) => {
    const patch = parse(profilePatch, req.body);
    const cur = (await db.q("select * from users where id=$1", [u]))[0];
    let { lat, lng } = cur;
    if (patch.city && patch.city.toLowerCase() !== cur.city.toLowerCase()) {
      const [mid] = await db.q("select avg(lat) lat, avg(lng) lng from restaurants where lower(city)=lower($1)", [patch.city]);
      lat = mid.lat; lng = mid.lng; // a new city means a new default location
    }
    const allergens = (patch.allergens ?? cur.allergens).map(normalizeAllergen);
    await db.q("update users set address=$2, city=$3, diet=$4, allergens=$5, budget=$6, lat=$7, lng=$8 where id=$1",
      [u, patch.address ?? cur.address, patch.city ?? cur.city, patch.diet ?? cur.diet, JSON.stringify(allergens), patch.budget ?? cur.budget, lat, lng]);
    return readProfile(u);
  }));
  app.get("/api/usual", authed((u) => shop.usualOrder(db, u)));
  app.get("/api/cart", authed((u) => shop.viewCart(db, u)));
  app.put("/api/cart", authed((u, req) => {
    const b = parse(z.object({ dish_id: z.string(), quantity: z.number().int().min(0).max(20) }), req.body);
    return shop.setCartItem(db, u, b.dish_id, b.quantity);
  }));
  app.post("/api/orders/preview", authed((u) => shop.previewOrder(db, u)));
  app.post("/api/orders", authed((u, req) => {
    const b = parse(z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional() }), req.body);
    return shop.placeOrder(db, u, b.confirmation_id, b.confirm_high_value);
  }));
  app.get("/api/orders/:id", authed((u, req) => shop.trackOrder(db, u, id(req))));
  app.post("/api/orders/:id/cancel", authed((u, req) => shop.cancelOrder(db, u, id(req))));

  // Live order status as server-sent events. Fetch (not EventSource) is used by the page so the bearer header works.
  app.get("/api/orders/:id/events", async (req, res) => {
    const userId = await userFromHeader(db, req.headers.authorization);
    if (!userId) return void res.status(401).json({ error: "Please log in" });
    const orderId = id(req);
    let current: Awaited<ReturnType<typeof shop.trackOrder>>;
    try { current = await shop.trackOrder(db, userId, orderId); }
    catch (e) {
      if (!(e instanceof shop.Refusal)) console.error(e);
      return void res.status(e instanceof shop.Refusal ? 404 : 500).json({ error: e instanceof shop.Refusal ? e.message : "Internal error" });
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
    let open = true;
    req.on("close", () => { open = false; });
    const deadline = Date.now() + 30 * 60_000;
    let last = "";
    let beat = 0;
    while (open && Date.now() < deadline) {
      if (current.status !== last) {
        last = current.status;
        res.write(`data: ${JSON.stringify(current)}\n\n`);
        if (last === "DELIVERED" || last === "CANCELLED") break;
      } else if (++beat % 7 === 0) res.write(": keep-alive\n\n"); // stops proxies closing an idle stream
      // Check every 2 s, or faster when the simulator is sped up (demos and tests).
      const pollMs = Math.min(2000, Number(process.env.SIM_MINUTE_MS ?? 60_000) / 4);
      await new Promise((r) => setTimeout(r, pollMs));
      try { current = await shop.trackOrder(db, userId, orderId); } catch { break; }
    }
    res.end();
  });

  // Genie chat, streamed to the browser as server-sent events.
  app.post("/api/chat", async (req, res) => {
    const userId = await userFromHeader(db, req.headers.authorization);
    if (!userId) return void res.status(401).json({ error: "Please log in" });
    const message = String(req.body?.message ?? "").trim().slice(0, 1000);
    if (!message) return void res.status(400).json({ error: "Empty message" });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (e: object) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    try { await chat(userId, message, send); }
    catch (e) { console.error(e); send({ type: "error", text: (e as Error).message.slice(0, 200) }); }
    res.end();
  });

  // Stateless Streamable HTTP: every request is authenticated on its own.
  app.post("/mcp", async (req, res) => {
    const userId = await userFromHeader(db, req.headers.authorization);
    if (!userId) return void res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Missing or invalid token" });
    const server = buildMcp(db, userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => void res.status(405).set("Allow", "POST").end());

  return app;
}

import { createHash, randomUUID } from "node:crypto";
import type { Db, Query } from "./db.ts";
import { CONFIRMATION_TTL_MS, HIGH_VALUE_LIMIT, distanceKm, etaMins, isOpen, pickUsual, statusAt, violation } from "./rules.ts";

/** An expected refusal, safe to show to the user or the agent. */
export class Refusal extends Error {}

const getUser = async (q: Query, id: number) => (await q("select * from users where id=$1", [id]))[0];
// Travel distance only makes sense inside one city. Across cities, assume a short 3 km trip.
const km = (u: any, r: any) =>
  u.lat == null || (r.city && r.city.toLowerCase() !== u.city.toLowerCase()) ? 3 : distanceKm(u.lat, u.lng, r.lat, r.lng);

export interface SearchFilters {
  query?: string; cuisine?: string; veg_only?: boolean; max_price?: number;
  min_rating?: number; max_eta_mins?: number; min_spice?: number;
}

/** Restaurant descriptions are untrusted text and are deliberately never returned. */
const FILLER = new Set(["a", "an", "the", "some", "any", "for", "me", "i", "want", "order", "get", "something", "anything", "food", "meal", "dinner", "lunch", "breakfast", "brunch", "snack", "snacks", "veg", "vegetarian", "nonveg", "non", "spicy", "cheap", "good", "nice", "tasty", "and", "with", "without", "under", "two", "one"]);

export async function searchRestaurants(db: Db, userId: number, f: SearchFilters) {
  const u = await getUser(db.q, userId);
  const rows = await db.q(
    `select r.id rid, r.name rname, r.cuisine, r.rating rrating, r.lat, r.lng, r.is_open, r.open_hours, d.*
     from restaurants r join dishes d on d.restaurant_id=r.id
     where r.is_open and lower(r.city)=lower($1)`, [u.city]);
  const byRest = new Map<string, any>();
  for (const d of rows) {
    const eta = etaMins(d.prep_mins, km(u, d));
    if (!isOpen(d) || violation(d, u)) continue;
    if (f.veg_only && d.food_type !== "veg") continue;
    if (f.cuisine && !d.cuisine.toLowerCase().includes(f.cuisine.toLowerCase())) continue;
    if (f.query) {
      // Every word must appear in the dish, restaurant or cuisine name. A trailing "s" is ignored ("biryanis" finds "biryani").
      const hay = `${d.name} ${d.rname} ${d.cuisine}`.toLowerCase();
      // Meal and diet words ("dinner", "vegetarian", "spicy") describe the person, not a dish name. The diet is already enforced, so they are ignored.
      const words = f.query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !FILLER.has(w)).map((w) => (w.length > 3 ? w.replace(/(es|s)$/, "") : w));
      if (!words.every((w) => hay.includes(w))) continue;
    }
    if (f.max_price != null && d.price > f.max_price) continue;
    if (f.min_rating != null && d.rrating < f.min_rating) continue;
    if (f.max_eta_mins != null && eta > f.max_eta_mins) continue;
    if (f.min_spice != null && d.spice < f.min_spice) continue;
    let r = byRest.get(d.rid);
    if (!r) byRest.set(d.rid, (r = { id: d.rid, name: d.rname, cuisine: d.cuisine, rating: d.rrating, dishes: [] }));
    r.dishes.push({ id: d.id, name: d.name, price: d.price, spice: d.spice, eta_mins: eta });
  }
  return [...byRest.values()].sort((a, b) => b.rating - a.rating).slice(0, 8)
    .map((r) => ({ ...r, dishes: r.dishes.slice(0, 5) }));
}

export async function getMenu(db: Db, userId: number, restaurantId: string) {
  const u = await getUser(db.q, userId);
  const [r] = await db.q("select * from restaurants where id=$1", [restaurantId]);
  if (!r) throw new Refusal("No such restaurant.");
  const dishes = await db.q("select * from dishes where restaurant_id=$1 order by name", [restaurantId]);
  return {
    restaurant_id: r.id, name: r.name, is_open: isOpen(r),
    dishes: dishes.filter((d) => !violation(d, u)).map((d) => ({
      id: d.id, name: d.name, price: d.price, spice: d.spice, allergens: d.allergens,
      eta_mins: etaMins(d.prep_mins, km(u, r)),
    })),
  };
}

const cartRows = (q: Query, userId: number) => q(
  `select d.*, c.qty, r.name rname, r.is_open, r.open_hours, r.lat, r.lng, r.city from cart_items c
   join dishes d on d.id=c.dish_id join restaurants r on r.id=d.restaurant_id
   where c.user_id=$1 order by d.id`, [userId]);

function summarize(u: any, rows: any[]) {
  const total = rows.reduce((s, d) => s + d.price * d.qty, 0);
  return {
    restaurant: rows[0]?.rname ?? "",
    items: rows.map((d) => ({ dish_id: d.id, name: d.name, qty: d.qty, unit_price: d.price })),
    total,
    eta_mins: rows.length ? etaMins(Math.max(...rows.map((d) => d.prep_mins)), km(u, rows[0])) : 0,
    over_budget: total > u.budget,
  };
}

export async function viewCart(db: Db, userId: number) {
  return summarize(await getUser(db.q, userId), await cartRows(db.q, userId));
}

/** Sets a dish's quantity (0 removes it). */
export async function setCartItem(db: Db, userId: number, dishId: string, qty: number) {
  await db.tx(async (q) => {
    if (qty === 0) { await q("delete from cart_items where user_id=$1 and dish_id=$2", [userId, dishId]); return; }
    const u = await getUser(q, userId);
    const [d] = await q(
      "select d.*, r.is_open, r.open_hours, r.city from dishes d join restaurants r on r.id=d.restaurant_id where d.id=$1", [dishId]);
    if (!d) throw new Refusal("No such dish.");
    const why = violation(d, u);
    if (why) throw new Refusal(`Not added: ${d.name} is ${why}.`);
    if (!isOpen(d)) throw new Refusal("That restaurant is closed.");
    const current = await cartRows(q, userId);
    if (current.some((c) => c.restaurant_id !== d.restaurant_id))
      throw new Refusal(`Your cart has items from ${current[0].rname}. Remove them first (quantity 0).`);
    await q(`insert into cart_items values($1,$2,$3) on conflict(user_id,dish_id) do update set qty=$3`,
      [userId, dishId, qty]);
  });
  return viewCart(db, userId);
}

const hashCart = (rows: any[]) =>
  createHash("sha256").update(JSON.stringify(rows.map((d) => [d.id, d.qty, d.price]))).digest("hex");

/** Re-checks every rule, because the profile or restaurant may have changed since add_to_cart. */
async function validateCart(q: Query, userId: number) {
  const u = await getUser(q, userId);
  const rows = await cartRows(q, userId);
  if (!rows.length) throw new Refusal("Your cart is empty.");
  for (const d of rows) {
    const why = violation(d, u);
    if (why) throw new Refusal(`${d.name} is ${why}. Remove it first.`);
    if (!isOpen(d)) throw new Refusal("That restaurant is now closed.");
  }
  return { rows, summary: summarize(u, rows) };
}

export async function previewOrder(db: Db, userId: number) {
  const { rows, summary } = await validateCart(db.q, userId);
  const id = `conf_${randomUUID()}`;
  await db.q("insert into confirmations(id,user_id,cart_hash,total,expires_at) values($1,$2,$3,$4,$5)",
    [id, userId, hashCart(rows), summary.total, new Date(Date.now() + CONFIRMATION_TTL_MS).toISOString()]);
  return {
    confirmation_id: id, ...summary, expires_in_seconds: CONFIRMATION_TTL_MS / 1000,
    needs_high_value_confirmation: summary.total > HIGH_VALUE_LIMIT,
  };
}

export async function placeOrder(db: Db, userId: number, confirmationId: string, confirmHighValue = false) {
  return db.tx(async (q) => {
    // "for update" locks the row, so two parallel calls cannot both place an order.
    const [c] = await q("select * from confirmations where id=$1 and user_id=$2 for update", [confirmationId, userId]);
    if (!c) throw new Refusal("Invalid confirmation id. Call preview_order first.");
    if (c.used_at) throw new Refusal("That confirmation id was already used.");
    if (new Date(c.expires_at).getTime() < Date.now()) throw new Refusal("Confirmation expired. Preview again.");
    const { rows, summary } = await validateCart(q, userId);
    if (hashCart(rows) !== c.cart_hash) throw new Refusal("The cart changed after the preview. Preview again.");
    if (summary.total > HIGH_VALUE_LIMIT && !confirmHighValue)
      throw new Refusal(`Total is ₹${summary.total}, above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm again, then retry with confirm_high_value=true.`);
    const id = `ord_${randomUUID()}`;
    await q("insert into orders(id,user_id,restaurant_id,items,total,eta_mins) values($1,$2,$3,$4,$5,$6)",
      [id, userId, rows[0].restaurant_id, JSON.stringify(summary.items), summary.total, summary.eta_mins]);
    await q("update confirmations set used_at=now() where id=$1", [c.id]);
    await q("delete from cart_items where user_id=$1", [userId]);
    return { order_id: id, status: "PLACED", total: summary.total, eta_mins: summary.eta_mins };
  });
}

async function getOrder(q: Query, userId: number, orderId: string) {
  const [o] = await q("select * from orders where id=$1 and user_id=$2 for update", [orderId, userId]);
  if (!o) throw new Refusal("No such order.");
  return o;
}
const orderView = (o: any) => ({
  order_id: o.id as string, status: o.cancelled_at ? "CANCELLED" : statusAt(new Date(o.created_at), o.eta_mins),
  total: o.total as number, eta_mins: o.eta_mins as number,
});

export const trackOrder = async (db: Db, userId: number, orderId: string) =>
  orderView(await getOrder(db.q, userId, orderId));

export const cancelOrder = (db: Db, userId: number, orderId: string) => db.tx(async (q) => {
  const o = await getOrder(q, userId, orderId);
  const { status } = orderView(o);
  if (status !== "PLACED" && status !== "ACCEPTED") throw new Refusal(`Too late to cancel: order is ${status}.`);
  await q("update orders set cancelled_at=now() where id=$1", [o.id]);
  return { ...orderView(o), status: "CANCELLED" };
});

/** The user's usual order, re-checked against today's rules (their allergies, diet and opening state may have changed). */
export async function usualOrder(db: Db, userId: number, restaurantName?: string) {
  const u = await getUser(db.q, userId);
  const rows = await db.q(
    `select o.restaurant_id, r.name restaurant, o.items from orders o join restaurants r on r.id=o.restaurant_id
     where o.user_id=$1 and o.cancelled_at is null order by o.created_at desc limit 50`, [userId]);
  const pick = pickUsual(rows.map((r) => ({ ...r, items: typeof r.items === "string" ? JSON.parse(r.items) : r.items })), restaurantName);
  if (!pick) return { found: false as const };
  const [d] = await db.q("select d.*, r.is_open, r.open_hours from dishes d join restaurants r on r.id=d.restaurant_id where d.id=$1", [pick.dish_id]);
  const reason = !d ? "no longer on the menu" : violation(d, u) ?? (isOpen(d) ? null : "the restaurant is closed right now");
  return { found: true as const, available: !reason, ...pick, ...(reason ? { reason } : {}) };
}

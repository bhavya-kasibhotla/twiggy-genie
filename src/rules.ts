/** Guardrails as pure functions. The LLM cannot talk its way past these. */
export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export interface Profile { diet: Diet; allergens: string[] }
export interface DishFacts { food_type: "veg" | "egg" | "nonveg"; jain: boolean; allergens: string[] }

export const HIGH_VALUE_LIMIT = 2000;
export const CONFIRMATION_TTL_MS = 5 * 60_000;

const ALIASES: Record<string, string> = {
  peanuts: "peanut", groundnut: "peanut", groundnuts: "peanut", milk: "dairy", lactose: "dairy",
  nuts: "tree_nut", "tree nuts": "tree_nut", "tree nut": "tree_nut", eggs: "egg", wheat: "gluten",
  soya: "soy", prawns: "shellfish", prawn: "shellfish",
  mungfali: "peanut", moongfali: "peanut", doodh: "dairy", anda: "egg", ande: "egg", jhinga: "shellfish", kaju: "tree_nut", badam: "tree_nut", gehu: "gluten",
};
export const normalizeAllergen = (a: string) => {
  const k = a.trim().toLowerCase();
  return ALIASES[k] ?? k;
};

/** Returns why a dish is forbidden for this user, or null if it is allowed. */
export function violation(dish: DishFacts, p: Profile): string | null {
  const mine = new Set(p.allergens.map(normalizeAllergen));
  const hit = dish.allergens.map(normalizeAllergen).filter((a) => mine.has(a));
  if (hit.length) return `contains your allergen: ${hit.join(", ")}`;
  if (p.diet === "veg" && dish.food_type !== "veg") return "not vegetarian";
  if (p.diet === "jain" && !(dish.food_type === "veg" && dish.jain)) return "not Jain-friendly";
  if (p.diet === "eggetarian" && dish.food_type === "nonveg") return "contains meat or fish";
  return null;
}

/** Opening hours are IST and may cross midnight, e.g. "18:00-02:00". */
export function withinHours(hours: string, now = new Date()) {
  const [from, to] = hours.split("-").map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  const mins = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return from <= to ? mins >= from && mins < to : mins >= from || mins < to;
}
/** The dataset's is_open flag always applies; clock-based hours are switched on by env. */
export const isOpen = (r: { is_open: boolean; open_hours: string }) =>
  r.is_open && (process.env.ENFORCE_OPEN_HOURS !== "1" || withinHours(r.open_hours));

/** Straight-line distance in km. */
export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  const r = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * r) / 2) ** 2 +
    Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(((bLng - aLng) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
/** ETA = prep time + travel at ~3 minutes per km (20 km/h). */
export const etaMins = (prep: number, km: number) => Math.round(prep + km * 3);

/** Each stage starts at this fraction of the order's ETA, and delivery lands exactly on the ETA. */
const STAGES = [[0, "PLACED"], [0.1, "ACCEPTED"], [0.25, "PREPARING"], [0.6, "OUT_FOR_DELIVERY"], [1, "DELIVERED"]] as const;
/** Order simulator: status is derived from elapsed time, so it survives server restarts. */
export function statusAt(createdAt: Date, etaMinutes: number, now = Date.now(), minuteMs = Number(process.env.SIM_MINUTE_MS ?? 60_000)) {
  const elapsed = (now - createdAt.getTime()) / minuteMs;
  return [...STAGES].reverse().find(([at]) => elapsed >= at * etaMinutes)?.[1] ?? "PLACED";
}

export interface PastOrder { restaurant_id: string; restaurant: string; items: { dish_id: string; name: string; qty: number }[] }
/**
 * The user's "usual", from past orders listed newest first: their most-ordered restaurant (ties go to the more recent one),
 * and there the dish that appears in the most orders, with the quantity they most often took. Optional restaurant name filter.
 */
export function pickUsual(orders: PastOrder[], hint?: string) {
  const list = hint ? orders.filter((o) => o.restaurant.toLowerCase().includes(hint.toLowerCase())) : orders;
  if (!list.length) return null;
  const byRestaurant = new Map<string, PastOrder[]>();
  for (const o of list) byRestaurant.set(o.restaurant_id, [...(byRestaurant.get(o.restaurant_id) ?? []), o]);
  let best: PastOrder[] = [];
  for (const group of byRestaurant.values()) if (group.length > best.length) best = group; // strict ">" keeps ties with the more recent
  const dishes = new Map<string, { name: string; qtys: number[] }>();
  for (const o of best) for (const i of o.items) {
    const d = dishes.get(i.dish_id) ?? { name: i.name, qtys: [] };
    d.qtys.push(i.qty); dishes.set(i.dish_id, d);
  }
  let top: [string, { name: string; qtys: number[] }] | undefined;
  for (const entry of dishes) if (!top || entry[1].qtys.length > top[1].qtys.length) top = entry;
  if (!top) return null;
  const count = new Map<number, number>();
  for (const q of top[1].qtys) count.set(q, (count.get(q) ?? 0) + 1);
  let quantity = top[1].qtys[0]; // newest first, so ties favour the most recent quantity
  for (const [q, c] of count) if (c > (count.get(quantity) ?? 0)) quantity = q;
  return { restaurant_id: best[0].restaurant_id, restaurant: best[0].restaurant, dish_id: top[0], name: top[1].name, quantity, times_ordered: top[1].qtys.length };
}

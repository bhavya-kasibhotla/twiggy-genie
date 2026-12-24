import { test } from "node:test";
import assert from "node:assert/strict";
import { statusAt } from "../src/rules.ts";

test("order status follows the order's own ETA, and delivery lands on the ETA", () => {
  const t0 = new Date("2026-01-01T00:00:00Z");
  const at = (eta: number, minutes: number) => statusAt(t0, eta, t0.getTime() + minutes * 60_000, 60_000);
  assert.equal(at(30, 0), "PLACED");
  assert.equal(at(30, 3), "ACCEPTED");
  assert.equal(at(30, 8), "PREPARING");
  assert.equal(at(30, 17), "PREPARING");
  assert.equal(at(30, 18), "OUT_FOR_DELIVERY");
  assert.equal(at(30, 29), "OUT_FOR_DELIVERY");
  assert.equal(at(30, 30), "DELIVERED");
  assert.equal(at(12, 12), "DELIVERED"); // a short order is delivered sooner
  assert.equal(at(60, 30), "PREPARING"); // 30 of 60 minutes is halfway, past 25% and before 60%
});

test("Hindi allergen words map to the dataset's allergens", async () => {
  const { normalizeAllergen, violation } = await import("../src/rules.ts");
  assert.equal(normalizeAllergen("mungfali"), "peanut");
  assert.equal(normalizeAllergen("Doodh"), "dairy");
  const dish = { food_type: "veg" as const, jain: false, allergens: ["peanut"] };
  assert.match(violation(dish, { diet: "veg", allergens: ["mungfali"] })!, /allergen/);
});

test("usual order: most-ordered restaurant, its most-ordered dish, the quantity taken most often", async () => {
  const { pickUsual } = await import("../src/rules.ts");
  const o = (rid: string, name: string, ...items: [string, string, number][]) =>
    ({ restaurant_id: rid, restaurant: name, items: items.map(([dish_id, n, qty]) => ({ dish_id, name: n, qty })) });
  const orders = [ // newest first
    o("R2", "Meghana's", ["D9", "Biryani", 1]),
    o("R1", "Spice Hub", ["D1", "Paneer Tikka", 2], ["D2", "Naan", 4]),
    o("R1", "Spice Hub", ["D1", "Paneer Tikka", 2]),
    o("R1", "Spice Hub", ["D1", "Paneer Tikka", 1]),
  ];
  assert.deepEqual(pickUsual(orders), { restaurant_id: "R1", restaurant: "Spice Hub", dish_id: "D1", name: "Paneer Tikka", quantity: 2, times_ordered: 3 });
  assert.equal(pickUsual(orders, "meghana")!.dish_id, "D9"); // asking "my usual from Meghana's"
  assert.equal(pickUsual(orders, "nowhere"), null);
  assert.equal(pickUsual([]), null);
  // a tie between restaurants goes to the more recent one
  assert.equal(pickUsual([o("R2", "B", ["D9", "X", 1]), o("R1", "A", ["D1", "Y", 1])])!.restaurant_id, "R2");
});

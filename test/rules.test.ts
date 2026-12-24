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
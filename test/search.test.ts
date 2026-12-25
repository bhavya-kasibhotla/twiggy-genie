import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { seed } from "../src/seed.ts";
import { searchRestaurants } from "../src/service.ts";

test("meal and diet words in the query are ignored, real dish names still filter", async () => {
  const db = await openDb("");
  await seed(db);
  const [u] = await db.q(
    `insert into users(email,password_hash,city,lat,lng,diet,allergens,budget)
     select 's@x','x','Hyderabad',avg(lat),avg(lng),'veg','["dairy"]',500 from restaurants where city='Hyderabad' returning id`);
  const n = async (f: any) => (await searchRestaurants(db, u.id, f)).reduce((a, r) => a + r.dishes.length, 0);
  const all = await n({});
  assert.ok(all > 0);
  assert.equal(await n({ query: "vegetarian dinner" }), all);
  assert.equal(await n({ query: "dinner" }), all);
  const biryani = await n({ query: "biryani" });
  assert.ok(biryani > 0 && biryani <= all);
  assert.equal(await n({ query: "chicken biryani" }), 0); // a veg user must never get chicken
});

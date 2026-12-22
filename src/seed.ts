import { readFileSync } from "node:fs";
import type { Db } from "./db.ts";

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), "utf8")) as any[];

/** Loads the official dataset once. Ids are kept exactly, because the contest tests use them. */
export async function seed(db: Db) {
  if ((await db.q("select 1 from restaurants limit 1")).length) return;
  await db.tx(async (q) => {
    await q(`insert into restaurants(id,name,city,cuisine,rating,lat,lng,is_open,open_hours,description)
      select id,name,city,cuisine,rating,lat,lng,is_open,open_hours,description
      from json_to_recordset($1::json) as x(id text,name text,city text,cuisine text,rating float8,
        lat float8,lng float8,is_open boolean,open_hours text,description text)`, [JSON.stringify(load("restaurants"))]);
    await q(`insert into dishes(id,restaurant_id,name,price,food_type,jain,spice,allergens,prep_mins,rating)
      select id,restaurant_id,name,price,veg_type,jain_friendly,spice_level,allergens,prep_minutes,rating
      from json_to_recordset($1::json) as x(id text,restaurant_id text,name text,price int,veg_type text,
        jain_friendly boolean,spice_level int,allergens jsonb,prep_minutes int,rating float8)`, [JSON.stringify(load("dishes"))]);
  });
}

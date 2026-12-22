import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export type Query = <T = any>(sql: string, params?: unknown[]) => Promise<T[]>;
export interface Db { q: Query; tx<T>(fn: (q: Query) => Promise<T>): Promise<T> }

const SCHEMA = `
create table if not exists users(
  id serial primary key, email text unique not null, password_hash text not null,
  address text not null default '', city text not null, lat float8, lng float8,
  diet text not null check (diet in ('veg','jain','eggetarian','nonveg')),
  allergens jsonb not null default '[]', budget int not null default 500);
create table if not exists tokens(token_hash text primary key, user_id int not null references users(id));
create table if not exists restaurants(
  id text primary key, name text not null, city text not null, cuisine text not null,
  rating float8 not null, lat float8 not null, lng float8 not null,
  is_open boolean not null default true, open_hours text not null default '00:00-24:00', description text not null default '');
create table if not exists dishes(
  id text primary key, restaurant_id text not null references restaurants(id), name text not null,
  price int not null check (price > 0), food_type text not null check (food_type in ('veg','egg','nonveg')),
  jain boolean not null, spice int not null, allergens jsonb not null, prep_mins int not null, rating float8 not null);
create index if not exists dishes_rest on dishes(restaurant_id);
create table if not exists cart_items(
  user_id int not null references users(id), dish_id text not null references dishes(id),
  qty int not null check (qty between 1 and 20), primary key(user_id, dish_id));
create table if not exists confirmations(
  id text primary key, user_id int not null references users(id), cart_hash text not null,
  total int not null, expires_at timestamptz not null, used_at timestamptz);
create table if not exists orders(
  id text primary key, user_id int not null references users(id), restaurant_id text not null,
  items jsonb not null, total int not null, eta_mins int not null,
  created_at timestamptz not null default now(), cancelled_at timestamptz);
`;

/** Real Postgres when DATABASE_URL is set; otherwise an embedded Postgres (no install needed). */
export async function openDb(url = process.env.DATABASE_URL, dir?: string): Promise<Db> {
  if (url) {
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(SCHEMA);
    return {
      q: async (sql, p) => (await pool.query(sql, p as any[])).rows,
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query("begin");
          const out = await fn(async (sql, p) => (await c.query(sql, p as any[])).rows);
          await c.query("commit");
          return out;
        } catch (e) { await c.query("rollback"); throw e; }
        finally { c.release(); }
      },
    };
  }
  const db = new PGlite(dir);
  await db.exec(SCHEMA);
  return {
    q: async (sql, p) => (await db.query(sql, p as any[])).rows as any[],
    tx: (fn) => db.transaction((t) => fn(async (sql, p) => (await t.query(sql, p as any[])).rows as any[])) as Promise<any>,
  };
}

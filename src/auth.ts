import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function hashPassword(pw: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(pw, salt, 32).toString("hex")}`;
}
export function checkPassword(pw: string, stored: string) {
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(scryptSync(pw, salt, 32), Buffer.from(hash, "hex"));
}
/** Only the hash is stored, so a leaked database does not leak usable tokens. */
export async function issueToken(db: Db, userId: number) {
  const token = `tg_${randomBytes(24).toString("base64url")}`;
  await db.q("insert into tokens values($1,$2)", [sha(token), userId]);
  return token;
}
export async function userFromHeader(db: Db, header?: string): Promise<number | null> {
  const token = header?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return null;
  const [row] = await db.q("select user_id from tokens where token_hash=$1", [sha(token)]);
  return row?.user_id ?? null;
}

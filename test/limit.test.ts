import { test } from "node:test";
import assert from "node:assert/strict";
import { rateLimit } from "../src/limit.ts";

test("rate limiter allows the quota, then blocks with Retry-After, per key", () => {
  const limit = rateLimit(3, 60_000, (req: any) => req.key);
  const run = (key: string) => {
    let status = 200, retry = "", passed = false;
    const res: any = { set: (_: string, v: string) => { retry = v; }, status: (s: number) => { status = s; return res; }, json: () => res };
    limit({ key } as any, res, () => { passed = true; });
    return { status, retry, passed };
  };
  for (let i = 0; i < 3; i++) assert.equal(run("a").passed, true);
  const blocked = run("a");
  assert.equal(blocked.passed, false);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.retry) > 0);
  assert.equal(run("b").passed, true); // other keys are unaffected
});

import type { NextFunction, Request, Response } from "express";

/** Small in-memory rate limiter: at most `max` requests per `windowMs` for each key. */
export function rateLimit(max: number, windowMs: number, key: (req: Request) => string) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const k = key(req);
    const recent = (hits.get(k) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      res.set("Retry-After", String(Math.ceil((recent[0] + windowMs - now) / 1000)));
      return void res.status(429).json({ error: "Too many requests. Please wait a moment and try again." });
    }
    recent.push(now);
    hits.set(k, recent);
    if (hits.size > 5000) for (const [name, times] of hits) if (now - times[times.length - 1] > windowMs) hits.delete(name);
    next();
  };
}

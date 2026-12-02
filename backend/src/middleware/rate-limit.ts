import type { RequestHandler } from "express";
import { sendError } from "./errors.js";

interface RateLimiterOptions {
  // Requests allowed per IP within the window.
  limit: number;
  windowMs: number;
  // The tests move the clock by hand.
  now?: () => number;
}

export type RateLimiter = RequestHandler & { trackedClients: () => number };

// NFR-08: a sliding window per client IP. req.ip is the address Nginx sends,
// because Express trusts only the local proxy (arquitectura 6.3). The times of
// the requests live in this instance's memory, so a deploy resets them; the
// lockout of NFR-03 is in the database. A 429 is not logged in the audit log
// (modelo-datos 4.1, discarded events).
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const now = options.now ?? Date.now;
  // At most `limit` times per IP, oldest first: rejected requests are not kept.
  const requests = new Map<string, number[]>();
  let lastSweep = now();

  // Without a timer: once per window, the IPs with no recent request are dropped.
  function sweep(current: number) {
    if (current - lastSweep < options.windowMs) return;
    lastSweep = current;
    for (const [ip, times] of requests) {
      if (times[times.length - 1] <= current - options.windowMs) requests.delete(ip);
    }
  }

  const limiter: RequestHandler = (req, res, next) => {
    const current = now();
    sweep(current);
    const ip = req.ip ?? "";
    const times = (requests.get(ip) ?? []).filter((time) => time > current - options.windowMs);
    if (times.length >= options.limit) {
      requests.set(ip, times);
      // Positive: every time kept is less than a window old.
      const seconds = Math.ceil((times[0] + options.windowMs - current) / 1000);
      res.set("Retry-After", String(seconds));
      sendError(
        res,
        429,
        "DEMASIADAS_PETICIONES",
        "Demasiadas peticiones. Espera unos minutos e intenta de nuevo.",
      );
      return;
    }
    times.push(current);
    requests.set(ip, times);
    next();
  };
  return Object.assign(limiter, { trackedClients: () => requests.size });
}

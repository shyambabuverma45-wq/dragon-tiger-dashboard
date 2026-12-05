import type {NextFunction, Request, Response} from 'express';

export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  keyPrefix?: string;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

export function createRateLimiter(opts: RateLimiterOptions) {
  const buckets = new Map<string, BucketEntry>();
  const prefix = opts.keyPrefix ?? 'setup';

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    // Periodically prune expired buckets
    if (buckets.size > 500) {
      for (const [k, entry] of buckets.entries()) {
        if (entry.resetAt <= now) buckets.delete(k);
      }
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${prefix}:${ip}`;
    const current = buckets.get(key);

    if (!current || current.resetAt <= now) {
      buckets.set(key, {count: 1, resetAt: now + opts.windowMs});
      res.setHeader('X-RateLimit-Limit', String(opts.max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, opts.max - 1)));
      next();
      return;
    }

    current.count += 1;
    const remaining = Math.max(0, opts.max - current.count);
    res.setHeader('X-RateLimit-Limit', String(opts.max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (current.count > opts.max) {
      const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Too many requests. Please wait ${retryAfterSec}s before trying again.`,
        retryAfterSec,
      });
      return;
    }

    next();
  };
}

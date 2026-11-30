import type { NextFunction, Request, Response } from 'express';
import { getClientIp } from './middleware.ts';

interface RateBucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, RateBucket>();

export function clearRateLimits(): void {
  buckets.clear();
}

export function createRateLimiter(options: {
  name: string;
  maxRequests: number;
  windowMs: number;
  keyFn?: (req: Request) => string;
}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const keyPart = options.keyFn ? options.keyFn(req) : getClientIp(req);
    const key = `${options.name}:${keyPart}`;
    const now = Date.now();

    const current = buckets.get(key);
    if (!current || current.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    current.count += 1;
    if (current.count > options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'Too many requests. Please wait before trying again.',
        retryAfterSeconds: retryAfterSec,
      });
      return;
    }

    next();
  };
}

/**
 * Neutralizes spreadsheet formula injection (CSV/XLSX injection) on exported cell values.
 * Values starting with =, +, -, @, tab, or carriage return are prefixed with a single quote.
 */
export function sanitizeSpreadsheetValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Strips raw control characters and normalizes user text safely without breaking legitimate punctuation.
 */
export function stripUnsafeControlChars(value: string): string {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

/**
 * Strict CORS middleware preventing arbitrary cross-origin credentialed API calls.
 */
export function strictCorsGuard(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (!origin) {
    next();
    return;
  }

  const host = req.headers.host;
  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/$/, '');
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/$/, '');
  const allowedOrigins = new Set<string>();
  if (host) {
    allowedOrigins.add(`http://${host}`);
    allowedOrigins.add(`https://${host}`);
  }
  if (forwardedHost) {
    allowedOrigins.add(`http://${forwardedHost}`);
    allowedOrigins.add(`https://${forwardedHost}`);
  }
  if (appUrl && appUrl !== 'MY_APP_URL') {
    allowedOrigins.add(appUrl);
  }
  if (renderUrl) {
    allowedOrigins.add(renderUrl);
  }

  if (allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,Idempotency-Key,X-Requested-With');
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  next();
}

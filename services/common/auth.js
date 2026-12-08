// services/common/auth.js — mots de passe (scrypt), jetons, comparaison en temps constant, limiteur d'essais.
import crypto from 'node:crypto';

const N = 16384, R = 8, P = 1, KEYLEN = 32;

/** "scrypt$salt$hash" (base64url). */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(password), salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${salt.toString('base64url')}$${h.toString('base64url')}`;
}
export function verifyPassword(password, stored) {
  try {
    const [alg, s, h] = String(stored).split('$'); if (alg !== 'scrypt') return false;
    const want = Buffer.from(h, 'base64url'); const got = crypto.scryptSync(String(password), Buffer.from(s, 'base64url'), want.length, { N, r: R, p: P });
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  } catch { return false; }
}
/** Comparaison de deux chaînes en temps constant (même longueur ou non). */
export function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest(); const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

/** Limiteur « N échecs par fenêtre » par clé (IP). */
export class FailLimiter {
  constructor({ max = 5, windowMs = 10 * 60_000, blockMs = 10 * 60_000 } = {}) { this.max = max; this.windowMs = windowMs; this.blockMs = blockMs; this.m = new Map(); }
  blocked(key, now = Date.now()) { const e = this.m.get(key); return !!e && e.until > now; }
  retryAfter(key, now = Date.now()) { const e = this.m.get(key); return e && e.until > now ? Math.ceil((e.until - now) / 1000) : 0; }
  fail(key, now = Date.now()) {
    const e = this.m.get(key) ?? { n: 0, first: now, until: 0 };
    if (now - e.first > this.windowMs) { e.n = 0; e.first = now; }
    e.n++; if (e.n >= this.max) { e.until = now + this.blockMs; e.n = 0; e.first = now; }
    this.m.set(key, e); if (this.m.size > 5000) this.gc(now);
  }
  ok(key) { this.m.delete(key); }
  gc(now = Date.now()) { for (const [k, e] of this.m) if (e.until < now && now - e.first > this.windowMs) this.m.delete(k); }
}

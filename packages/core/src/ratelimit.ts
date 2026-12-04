/** Cubeta de fichas: `capacity` de ráfaga, se rellena a `refillPerSec`. */
export interface BucketConfig {
  capacity: number;
  refillPerSec: number;
}

export interface RateLimitConfig {
  perContact: BucketConfig;
  global: BucketConfig;
  /** Máximo de cubetas por contacto en memoria; las más viejas se descartan. */
  maxContacts?: number;
}

export const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  perContact: { capacity: 5, refillPerSec: 0.2 }, // ráfaga de 5, luego 1 cada 5 s
  global: { capacity: 50, refillPerSec: 5 },
};

interface Bucket {
  tokens: number;
  at: number;
}

export type RateDecision = { ok: true } | { ok: false; scope: "contact" | "global" };

/**
 * Límite en memoria, de un solo proceso. Protege el gasto del LLM (OWASP LLM10).
 * Con varias réplicas habría que moverlo al Store (pendiente, fuera de v0.1).
 */
export class RateLimiter {
  private readonly contacts = new Map<string, Bucket>();
  private readonly globalBucket: Bucket;
  private readonly cfg: RateLimitConfig;

  constructor(cfg: RateLimitConfig = DEFAULT_RATE_LIMIT, nowMs = 0) {
    this.cfg = cfg;
    this.globalBucket = { tokens: cfg.global.capacity, at: nowMs };
  }

  take(contactId: string, nowMs: number): RateDecision {
    const contact = this.bucket(contactId, nowMs);
    refill(contact, this.cfg.perContact, nowMs);
    refill(this.globalBucket, this.cfg.global, nowMs);
    if (contact.tokens < 1) return { ok: false, scope: "contact" };
    if (this.globalBucket.tokens < 1) return { ok: false, scope: "global" };
    contact.tokens -= 1;
    this.globalBucket.tokens -= 1;
    return { ok: true };
  }

  private bucket(key: string, nowMs: number): Bucket {
    let b = this.contacts.get(key);
    if (b) {
      // Reinserta para mantener orden de uso reciente.
      this.contacts.delete(key);
    } else {
      b = { tokens: this.cfg.perContact.capacity, at: nowMs };
      const max = this.cfg.maxContacts ?? 10_000;
      if (this.contacts.size >= max) {
        const oldest = this.contacts.keys().next().value;
        if (oldest !== undefined) this.contacts.delete(oldest);
      }
    }
    this.contacts.set(key, b);
    return b;
  }
}

function refill(b: Bucket, cfg: BucketConfig, nowMs: number): void {
  const elapsed = Math.max(0, nowMs - b.at) / 1000;
  b.tokens = Math.min(cfg.capacity, b.tokens + elapsed * cfg.refillPerSec);
  b.at = nowMs;
}

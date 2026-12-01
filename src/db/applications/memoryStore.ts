import { LRUCache } from 'lru-cache';
import type { ApplicationRow } from './types.js';

/**
 * Bounded in-memory application cache to prevent unbounded heap memory leaks (OOM).
 * Replaces the previously unbounded Map with an LRU policy.
 * Max entries: 500, TTL: 15 minutes.
 */
export const memoryApplications = new LRUCache<string, ApplicationRow>({
  max: 500,
  ttl: 15 * 60 * 1000,
});

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { configHome } from '../core/config.js';
import type { AdapterContext } from '../core/types.js';
import { monidReady, monidRun } from './monid.js';

/**
 * Monid's Free Social API: Reddit, TikTok and YouTube for $0, shared limits of
 * 50 calls an hour and 200 a day (reset 00:00 UTC). scour counts its own calls
 * across every process on this machine and stops just short of the limits, so
 * the adapters can fall back to their own routes instead of hitting a refusal.
 *
 * Only the /free/ endpoints are ever called here. If Monid ever reports a
 * charge on one, the route is switched off for the day.
 */
export const SOCIAL_PER_HOUR = 48;
export const SOCIAL_PER_DAY = 195;

export class QuotaOut extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaOut';
  }
}

interface State { calls: number[]; blockedUntil?: number; why?: string }

const file = () => path.join(configHome(), 'monid-social.json');
let book: Promise<unknown> = Promise.resolve();
async function load(): Promise<State> {
  try {
    const s = JSON.parse(await fs.readFile(file(), 'utf-8')) as State;
    return { calls: (s.calls ?? []).filter((t) => typeof t === 'number'), blockedUntil: s.blockedUntil, why: s.why };
  } catch {
    return { calls: [] };
  }
}
async function save(s: State): Promise<void> {
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await fs.writeFile(file(), JSON.stringify(s), { mode: 0o600 });
}

export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/** Room left now, or when there will be room again. */
export function quotaCheck(s: State, now: number): { ok: true; hourLeft: number; dayLeft: number } | { ok: false; until: number; why: string } {
  if (s.blockedUntil && s.blockedUntil > now) return { ok: false, until: s.blockedUntil, why: s.why ?? 'Monid asked scour to wait' };
  const dayStart = nextUtcMidnight(now) - 86_400_000;
  const today = s.calls.filter((t) => t >= dayStart);
  const hour = s.calls.filter((t) => now - t < 3_600_000).sort((a, b) => a - b);
  if (today.length >= SOCIAL_PER_DAY) return { ok: false, until: nextUtcMidnight(now), why: `${today.length} free social calls today, the daily limit` };
  if (hour.length >= SOCIAL_PER_HOUR) return { ok: false, until: hour[hour.length - SOCIAL_PER_HOUR]! + 3_600_000, why: `${hour.length} free social calls in the last hour, the hourly limit` };
  return { ok: true, hourLeft: SOCIAL_PER_HOUR - hour.length, dayLeft: SOCIAL_PER_DAY - today.length };
}

/** Monid is set up and the free quota has room for `calls` more. */
export async function socialReady(calls = 1): Promise<boolean> {
  if (!(await monidReady())) return false;
  const q = quotaCheck(await load(), Date.now());
  return q.ok && q.hourLeft >= calls && q.dayLeft >= calls;
}

export async function socialStatus(): Promise<string> {
  if (!(await monidReady())) return 'Monid free social API: not set up';
  const q = quotaCheck(await load(), Date.now());
  return q.ok
    ? `Monid free social API: ${q.hourLeft} calls left this hour, ${q.dayLeft} today`
    : `Monid free social API: paused until ${new Date(q.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (${q.why}); scour's own routes are used meanwhile`;
}

/**
 * One free social call, e.g. social(ctx, 'reddit/post', { post: url }).
 * Throws QuotaOut when the limits are reached (the caller falls back), or an
 * Error when the call itself failed.
 */
export async function social<T = any>(ctx: Pick<AdapterContext, 'budget' | 'log'>, endpoint: string, body: Record<string, unknown>): Promise<T> {
  if (!(await monidReady())) throw new QuotaOut('Monid is not set up');
  // Take a slot: one at a time within this process, so parallel calls are all counted.
  const slot = book.then(async () => {
    const now = Date.now();
    const s = await load();
    const q = quotaCheck(s, now);
    if (!q.ok) throw new QuotaOut(`Monid free social API paused until ${new Date(q.until).toISOString().slice(11, 16)} UTC: ${q.why}`);
    s.calls = [...s.calls.filter((t) => now - t < 86_400_000 * 2), now];
    await save(s);
  });
  book = slot.catch(() => {});
  await slot;
  try {
    const r = await monidRun(ctx, 'sft', `/free/${endpoint}`, { body }, { estimateUsd: 0, waitSec: 90 });
    if (r.costUsd > 0) {
      await save({ ...(await load()), blockedUntil: nextUtcMidnight(Date.now()), why: `Monid charged $${r.costUsd.toFixed(4)} for a free call; switched off for today` });
      ctx.log.warn(`monid charged $${r.costUsd.toFixed(4)} for /free/${endpoint}; free social route switched off until tomorrow`);
    }
    if (r.status !== 'COMPLETED' || (r.providerStatus ?? 200) >= 400) {
      const msg = typeof r.output === 'object' && r.output ? JSON.stringify(r.output).slice(0, 160) : r.status;
      throw new Error(`monid /free/${endpoint}: ${r.status}${r.providerStatus ? ` (HTTP ${r.providerStatus})` : ''} ${msg}`);
    }
    return r.output as T;
  } catch (err) {
    const e = err as Error & { code?: string; retryAfterSec?: number };
    if (e.code === 'RATE_LIMITED' || /rate.?limit|quota|429/i.test(e.message)) {
      const until = Date.now() + (e.retryAfterSec ? e.retryAfterSec * 1000 : 3_600_000);
      await save({ ...(await load()), blockedUntil: until, why: 'Monid rate-limited the free social API' });
      throw new QuotaOut(`Monid free social API rate-limited; paused until ${new Date(until).toISOString().slice(11, 16)} UTC`);
    }
    throw err;
  }
}

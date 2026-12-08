import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tidy } from '../core/extract.js';
import { Tier, TierError, type AdapterContext, type Document, type SearchResult } from '../core/types.js';
import { makeDoc, prov, truncate } from '../adapters/_helpers.js';

const exec = promisify(execFile);

/**
 * Monid (monid.ai): hundreds of data endpoints behind one key, run through the
 * user's own `monid` CLI and key. scour treats it as the last rung:
 *
 *  - free endpoints ($0, rate-limited per workspace) are used automatically
 *    once every free scour route has failed;
 *  - paid endpoints only run when the call allows the paid tier AND the price
 *    fits the --max-cost budget, and every cent is charged to scour's ledger.
 *
 * Off with SCOUR_MONID=off. Nothing runs if the CLI or a key is missing.
 */

export interface MonidPrice { value: number; unit?: string; type?: string }
export interface MonidEndpoint {
  provider: string;
  endpoint: string;
  description?: string;
  price: MonidPrice;
  tags: string[];
  label?: string;
  limits?: string;
  health?: string;
  alternatives?: MonidEndpoint[];
}
export interface MonidRun {
  runId?: string;
  status: string;
  providerStatus?: number;
  output: any;
  costUsd: number;
  hints?: Record<string, string>;
}

let ready: Promise<boolean> | undefined;

/** The CLI is installed and has an active key (checked once per process). */
export function monidReady(): Promise<boolean> {
  if (/^(0|off|false|no)$/i.test(process.env.SCOUR_MONID ?? '')) return Promise.resolve(false);
  ready ??= cli(['keys', 'list'], 20_000).then((out) => /★|\bactive\b/i.test(out) && /monid_/.test(out), () => false);
  return ready;
}

async function cli(args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await exec('monid', args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } });
  return stdout;
}

async function cliJson<T>(args: string[], timeoutMs: number): Promise<T> {
  try {
    return JSON.parse(await cli([...args, '-j'], timeoutMs)) as T;
  } catch (err) {
    const e = err as Error & { stdout?: string; stderr?: string };
    // A provider error still prints the run as JSON and exits 1.
    if (e.stdout?.trim().startsWith('{')) return JSON.parse(e.stdout) as T;
    const msg = `${e.stderr ?? ''}`.split('\n').find((l) => /error/i.test(l))?.replace(/^monid:\s*/, '') ?? e.message.split('\n')[0];
    throw new Error(`monid: ${msg}`);
  }
}

/** USD from a Monid amount: plain USD, or micro-dollars in billing reports. */
export function usd(amount: { value?: number; unit?: string } | undefined): number {
  if (!amount || typeof amount.value !== 'number') return 0;
  return amount.unit === 'MICRO_DOLLAR' ? amount.value / 1e6 : amount.value;
}

function toEndpoint(r: any): MonidEndpoint {
  return {
    provider: r.provider,
    endpoint: r.endpoint,
    description: r.description,
    price: { value: usd(r.price?.amount), unit: r.price?.unit, type: r.price?.type },
    tags: r.tags ?? [],
    label: r.label,
    limits: r.limits,
    health: r.metrics?.status ? `${r.metrics.status}${r.metrics.runTimeMs?.p50 ? ` ${(r.metrics.runTimeMs.p50 / 1000).toFixed(1)}s` : ''}` : undefined,
    alternatives: (r.alternatives ?? []).map((a: any) => ({ provider: r.provider, endpoint: a.endpoint, price: { value: usd(a.price?.amount) }, tags: a.tags ?? [], label: a.label, limits: a.limits })),
  };
}

/** Endpoints that fit a need, best first (free: discover costs nothing). */
export async function monidDiscover(query: string, opts: { limit?: number; tags?: string[] } = {}): Promise<MonidEndpoint[]> {
  const args = ['discover', '-q', query, '-l', String(opts.limit ?? 8)];
  if (opts.tags?.length) args.push('--tags', opts.tags.join(','));
  const res = await cliJson<{ results?: any[] }>(args, 60_000);
  return (res.results ?? []).map(toEndpoint);
}

/** Full details: input schema, price, offer and limits (free). */
export async function monidInspect(provider: string, endpoint: string): Promise<any> {
  return cliJson(['inspect', '-p', provider, '-e', endpoint], 60_000);
}

/**
 * Run an endpoint, inside scour's budget. `estimateUsd` is checked before the
 * run (refused if it does not fit), the actual cost is charged after.
 */
export async function monidRun(
  ctx: Pick<AdapterContext, 'budget' | 'log'>,
  provider: string,
  endpoint: string,
  input: { body?: unknown; query?: unknown; path?: unknown },
  opts: { estimateUsd: number; waitSec?: number },
): Promise<MonidRun> {
  if (opts.estimateUsd > 0 && !ctx.budget.canAfford(opts.estimateUsd)) {
    throw new TierError(
      `Monid ${provider} ${endpoint} costs about $${opts.estimateUsd.toFixed(4)} a call; the budget allows $${Math.max(0, ctx.budget.capUsd - ctx.budget.spentUsd).toFixed(4)}. ` +
        'Raise it with --max-cost (and --max-tier paid) to allow paid Monid calls.',
      Tier.Paid,
      false,
    );
  }
  const args = ['run', '-p', provider, '-e', endpoint, '-w', String(opts.waitSec ?? 90)];
  if (input.body !== undefined) args.push('-i', JSON.stringify(input.body));
  if (input.query !== undefined) args.push('--query', JSON.stringify(input.query));
  if (input.path !== undefined) args.push('--path', JSON.stringify(input.path));
  const r = await cliJson<any>(args, ((opts.waitSec ?? 90) + 30) * 1000);
  if (r?.error) {
    const e = new Error(`monid: ${r.error.message ?? r.error.code}`) as Error & { code?: string; retryAfterSec?: number };
    e.code = r.error.code;
    e.retryAfterSec = Number(r.error.retryAfter ?? /retry after (\d+)/i.exec(r.error.message ?? '')?.[1]) || undefined;
    throw e;
  }
  const costUsd = usd(r.billing?.reportedCost ?? r.cost);
  if (costUsd > 0) {
    // Already spent at Monid: record it even if it went past the cap, and say so.
    try {
      ctx.budget.charge(costUsd, `monid ${provider}${endpoint}`);
    } catch {
      ctx.log.warn(`monid ${provider}${endpoint} cost $${costUsd.toFixed(4)}, more than the remaining budget`);
    }
  }
  return { runId: r.runId, status: r.status, providerStatus: r.providerResponse?.httpStatus, output: r.output, costUsd, hints: r.hints };
}

// ---------------------------------------------------------------- reading pages

const FREE_FETCH = { provider: 'tinyfish', endpoint: '/free/fetch' };
const PAID_SCRAPE = { provider: 'context.dev', endpoint: '/web/scrape/markdown', price: 0.002 };

/** Pages Monid must never be asked for: local and private addresses. */
export function fetchable(url: URL): boolean {
  if (!/^https?:$/.test(url.protocol)) return false;
  const h = url.hostname;
  return !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$|0\.0\.0\.0)/i.test(h) && !h.endsWith('.local') && !h.endsWith('.internal');
}

/**
 * Read a page through Monid after scour's own routes failed: the free fetcher
 * first, then (paid tier and budget permitting) a rendering scraper with
 * proxies. Throws when neither gives a usable page.
 */
export async function monidFetch(url: URL, ctx: AdapterContext): Promise<Document> {
  if (!fetchable(url)) throw new TierError(`Monid is not used for local or private addresses (${url.hostname})`, Tier.Paid, false);
  const errors: string[] = [];

  try {
    const r = await monidRun(ctx, FREE_FETCH.provider, FREE_FETCH.endpoint, { body: { urls: [url.href], format: 'markdown' } }, { estimateUsd: 0, waitSec: 60 });
    const page = r.output?.results?.[0];
    const text: string = page?.text ?? '';
    if (r.status === 'COMPLETED' && text.trim().length >= 200 && !looksWalled(text)) {
      return pageDoc(url, { title: page.title, text, author: page.author, published: page.published_date, finalUrl: page.final_url }, 'monid free fetch (tinyfish)', Tier.Headless, r.costUsd);
    }
    errors.push(`free fetch: ${r.output?.errors?.[0]?.error ?? (text ? 'login wall or too little text' : `no text (${r.status})`)}`);
  } catch (err) {
    errors.push(`free fetch: ${(err as Error).message}`);
  }

  const paidAllowed = (ctx.options.maxTier ?? ctx.config.maxTier) >= Tier.Paid;
  if (!paidAllowed) {
    errors.push(`paid scrape ($${PAID_SCRAPE.price}/page) not tried: needs --max-tier paid and a --max-cost budget`);
  } else {
    try {
      const r = await monidRun(ctx, PAID_SCRAPE.provider, PAID_SCRAPE.endpoint, { query: { url: url.href, useMainContentOnly: true, includeLinks: true } }, { estimateUsd: PAID_SCRAPE.price, waitSec: 90 });
      const out = r.output ?? {};
      const md: string = typeof out === 'string' ? out : out.markdown ?? out.data?.markdown ?? out.content ?? out.text ?? '';
      const status: string = out.content_status ?? 'ok';
      if (md.trim().length >= 200 && /^(ok|redirected)$/.test(status)) {
        return pageDoc(url, { title: out.metadata?.title ?? out.title, text: md, author: out.metadata?.author, finalUrl: out.metadata?.finalUrl }, `monid paid scrape (context.dev, $${r.costUsd.toFixed(4)})`, Tier.Paid, r.costUsd);
      }
      errors.push(`paid scrape: ${status}${r.costUsd ? ` (charged $${r.costUsd.toFixed(4)})` : ''}`);
    } catch (err) {
      errors.push(`paid scrape: ${(err as Error).message}`);
    }
  }
  throw new TierError(`Monid could not read it either:\n  ${errors.join('\n  ')}`, Tier.Paid, false);
}

const WALL = /(log ?in|sign ?in|sign up) to (continue|see|view)|verify you are (a )?human|access denied|enable javascript and cookies/i;
function looksWalled(text: string): boolean {
  return text.length < 1500 && WALL.test(text);
}

function pageDoc(
  url: URL,
  p: { title?: string; text: string; author?: string; published?: string; finalUrl?: string },
  strategy: string,
  tier: Tier,
  costUsd: number,
): Document {
  const title = p.title?.trim() || url.hostname;
  return makeDoc({
    url: url.href,
    source: 'web',
    kind: 'article',
    title,
    text: tidy(p.text.trim().startsWith('#') ? p.text : `# ${title}\n\n${p.text}`),
    excerpt: truncate(p.text.replace(/[#*_>\[\]()]/g, ' ').replace(/\s+/g, ' ').trim(), 280) || undefined,
    author: p.author ? { name: p.author } : undefined,
    publishedAt: p.published ?? undefined,
    extra: { via: 'monid' },
    provenance: prov({ tier, adapter: 'monid', strategy, finalUrl: p.finalUrl ?? url.href, httpStatus: 200, costUsd }),
  });
}

// ---------------------------------------------------------------- search

/** Monid's free web search (500 an hour per workspace). */
export async function monidSearch(query: string, ctx: AdapterContext, limit = 10): Promise<SearchResult[]> {
  const r = await monidRun(ctx, 'tinyfish', '/free/search', { query: { query } }, { estimateUsd: 0, waitSec: 45 });
  if (r.status !== 'COMPLETED') throw new Error(`monid search: ${r.status}`);
  return (r.output?.results ?? []).slice(0, limit).map((x: any) => ({
    title: x.title ?? x.url,
    url: x.url,
    snippet: x.snippet ? truncate(String(x.snippet).replace(/\s+/g, ' '), 300) : undefined,
    source: 'web',
    publishedAt: x.date ?? undefined,
    extra: { engine: 'monid (tinyfish)', site: x.site_name },
  }));
}

// ---------------------------------------------------------------- explicit use (scour monid, scour_monid)

/** The current wallet balance in USD (free to ask). */
export async function monidBalance(): Promise<number | undefined> {
  const r = await cliJson<{ balance?: { value?: number } }>(['balance'], 30_000).catch(() => undefined);
  return r?.balance?.value;
}

const priceText = (e: MonidEndpoint) => (e.price.value === 0 ? 'free' : `$${e.price.value}${e.price.type === 'PER_RESULT' ? '/result' : '/call'}`);

/** Endpoints that fit a need, as a Markdown table. */
export async function monidFindText(need: string, opts: { freeOnly?: boolean; limit?: number } = {}): Promise<string> {
  const list = await monidDiscover(need, { limit: opts.limit ?? 8, tags: opts.freeOnly ? ['free'] : undefined });
  if (!list.length) return `Monid has nothing for "${need}".`;
  const rows = list.flatMap((e) => [
    `| ${e.provider} | ${e.endpoint} | ${priceText(e)} | ${(e.description ?? '').replace(/\|/g, '/').slice(0, 90)} | ${e.health ?? ''} |`,
    ...(e.alternatives ?? []).map((a) => `| ↳ | ${a.endpoint} | ${priceText(a)} | ${a.label ?? ''}${a.limits ? `: ${a.limits}` : ''} | |`),
  ]);
  return [
    `Monid endpoints for "${need}":`,
    '',
    '| Provider | Endpoint | Price | What it does | Health |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    'Next: show one for its inputs, then run it. Free ones run with no budget; paid ones need --max-cost.',
  ].join('\n');
}

/** One endpoint's price, limits and inputs, in plain words. */
export async function monidShowText(provider: string, endpoint: string): Promise<string> {
  const r = await monidInspect(provider, endpoint);
  const price = usd(r.price?.amount);
  const fields = (schema: any, where: string): string[] =>
    Object.entries(schema?.properties ?? {}).map(([k, v]: [string, any]) =>
      `- ${k} (${where}${(schema.required ?? []).includes(k) ? ', required' : ''}${v.type ? `, ${v.type}` : ''}): ${String(v.description ?? '').slice(0, 200)}`);
  const inputs = [...fields(r.input?.body, 'body'), ...fields(r.input?.queryParams, 'query'), ...fields(r.input?.pathParams, 'path')];
  const per = r.price?.type === 'PER_RESULT' ? 'per result' : `per ${r.price?.unit ?? 'call'}`;
  return [
    `# ${r.providerName ?? r.provider} ${r.endpoint}`,
    '',
    r.description ?? '',
    '',
    `Price: ${price === 0 ? 'free' : `$${price} ${per}`}${r.offer ? ` · ${r.offer.label}${r.offer.limits ? ` (${r.offer.limits})` : ''}` : ''}`,
    r.metrics?.status ? `Health: ${r.metrics.status}` : '',
    '',
    '## Inputs',
    '',
    ...(inputs.length ? inputs : ['(none)']),
    '',
    r.summary ? `## Notes\n\n${String(r.summary).slice(0, 1500)}` : '',
  ].join('\n');
}

/** Run an endpoint within the budget; the result as JSON plus what it cost. */
export async function monidRunText(
  ctx: Pick<AdapterContext, 'budget' | 'log'>,
  provider: string,
  endpoint: string,
  input: { body?: unknown; query?: unknown; path?: unknown },
  maxChars = 40_000,
): Promise<{ text: string; costUsd: number }> {
  const info = await monidInspect(provider, endpoint);
  const estimate = usd(info.price?.amount);
  const r = await monidRun(ctx, provider, endpoint, input, { estimateUsd: estimate, waitSec: 110 });
  const json = JSON.stringify(r.output ?? null, null, 2);
  const ok = r.status === 'COMPLETED' && (r.providerStatus ?? 200) < 400;
  const lines = [
    `Monid ${provider} ${endpoint}: ${r.status}${r.providerStatus ? ` (provider HTTP ${r.providerStatus})` : ''} · cost $${r.costUsd.toFixed(4)}${r.runId ? ` · run ${r.runId}` : ''}`,
    estimate > 0 && info.price?.type === 'PER_RESULT' ? 'Priced per result: keep result limits small.' : '',
    ok ? '' : 'The provider did not return usable data (your Monid key is fine).',
    '',
    json.length > maxChars ? `${json.slice(0, maxChars)}\n… (${json.length - maxChars} more characters)` : json,
  ];
  return { costUsd: r.costUsd, text: lines.filter((l, i) => l !== '' || i === 3).join('\n') };
}

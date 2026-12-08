import { tidy } from '../core/extract.js';
import { Tier, TierError, type Adapter, type AdapterContext, type Document, type HealthReport, type SearchResult } from '../core/types.js';
import { human, makeDoc, prov, renderThread, truncate } from './_helpers.js';

/**
 * TikTok: videos (caption, counts, what is said, comments), profiles with
 * their latest videos, and search. Read through Monid's free social API, the
 * only free route that works (TikTok's pages are app shells), so it needs
 * Monid set up and counts toward its free quota (50 calls/hour, 200/day).
 */
interface TtVideo {
  id: string; url: string; text?: string; author?: { handle?: string; displayName?: string | null };
  likes?: number; comments?: number; shares?: number; views?: number; durationSeconds?: number;
  postedAt?: string; thumbnailUrl?: string; hashtags?: string[];
}
interface TtComment { id: string; author?: string | { handle?: string }; text?: string; likes?: number; replies?: number; postedAt?: string }

export function tiktokRef(url: URL): { kind: 'video'; id?: string; handle?: string } | { kind: 'profile'; handle: string } | { kind: 'short' } | null {
  if (/^(vm|vt)\.tiktok\.com$/i.test(url.hostname) || /^\/t\/\w+/.test(url.pathname)) return { kind: 'short' };
  const v = /^\/@([\w.-]+)\/(?:video|photo)\/(\d+)/.exec(url.pathname);
  if (v) return { kind: 'video', handle: v[1], id: v[2] };
  const p = /^\/@([\w.-]+)\/?$/.exec(url.pathname);
  if (p) return { kind: 'profile', handle: p[1]! };
  return null;
}

export const tiktokAdapter: Adapter = {
  name: 'tiktok',
  priority: 50,

  match(url: URL): boolean {
    return /(^|\.)tiktok\.com$/i.test(url.hostname) && !!tiktokRef(url);
  },

  async fetch(url: URL, ctx: AdapterContext): Promise<Document> {
    const ref = tiktokRef(url)!;
    const { socialReady, social, socialStatus } = await import('../providers/social.js');
    const wantComments = ctx.options.comments !== false && ctx.options.comments !== 0;
    const wantTranscript = ctx.options.transcript !== false;
    const calls = ref.kind === 'profile' ? 2 : 1 + (wantComments ? 1 : 0) + (wantTranscript ? 1 : 0);
    if (!(await socialReady(calls))) {
      throw new TierError(`TikTok is read through Monid's free social API. ${await socialStatus()}.`, Tier.Native);
    }
    return ref.kind === 'profile' ? profile(ref.handle, ctx, social) : video(url.href, ctx, social, wantComments, wantTranscript);
  },

  async search(query: string, ctx: AdapterContext, limit = 10): Promise<SearchResult[]> {
    const { socialReady, social, socialStatus } = await import('../providers/social.js');
    if (!(await socialReady())) throw new TierError(`TikTok search needs Monid's free social API. ${await socialStatus()}.`, Tier.Native);
    const out = await social<{ videos?: TtVideo[] }>(ctx, 'tiktok/search', { query, limit: Math.min(Math.max(limit, 1), 20) });
    return (out.videos ?? []).map((v) => ({
      title: truncate((v.text ?? '').replace(/\s+/g, ' '), 120) || `TikTok by @${v.author?.handle}`,
      url: v.url,
      snippet: v.text ? truncate(v.text.replace(/\s+/g, ' '), 300) : undefined,
      source: 'tiktok',
      publishedAt: v.postedAt,
      author: { handle: v.author?.handle, name: v.author?.displayName ?? undefined, url: v.author?.handle ? `https://www.tiktok.com/@${v.author.handle}` : undefined },
      engagement: { views: v.views, score: v.likes, comments: v.comments, shares: v.shares },
      extra: { durationSec: v.durationSeconds, via: 'monid' },
    }));
  },

  async health(): Promise<HealthReport> {
    const { socialStatus } = await import('../providers/social.js');
    const { monidReady } = await import('../providers/monid.js');
    const ready = await monidReady();
    return {
      adapter: 'tiktok',
      status: ready ? 'ready' : 'degraded',
      detail: ready ? `Videos, transcripts, comments, profiles and search. ${await socialStatus()}.` : 'Needs Monid (free social API).',
      fix: ready ? undefined : 'npm i -g @monid-ai/cli, then monid keys add -k <key> -l main',
      capabilities: ready ? ['video', 'transcript', 'comments', 'profile', 'search'] : [],
    };
  },
};

type Social = <T>(ctx: Pick<AdapterContext, 'budget' | 'log'>, endpoint: string, body: Record<string, unknown>) => Promise<T>;

async function video(href: string, ctx: AdapterContext, social: Social, wantComments: boolean, wantTranscript: boolean): Promise<Document> {
  const [v, t, c] = await Promise.all([
    social<TtVideo>(ctx, 'tiktok/video', { video: href }),
    wantTranscript ? social<{ text?: string; language?: string | null }>(ctx, 'tiktok/transcript', { video: href }).catch((e) => ({ error: (e as Error).message })) : undefined,
    wantComments ? social<{ comments?: TtComment[] }>(ctx, 'tiktok/comments', { video: href, limit: 50 }).catch(() => ({ comments: [] })) : undefined,
  ]);
  if (!v?.id) throw new TierError('Monid returned no TikTok video for this link (deleted, private or region-locked).', Tier.Native, false);
  const handle = v.author?.handle ?? 'unknown';
  const transcript = t && 'text' in t ? (t.text ?? '').trim() : '';
  const comments = (c?.comments ?? []).map((x) => makeDoc({
    url: `${v.url}?comment=${x.id}`, source: 'tiktok', nativeId: x.id, kind: 'comment', text: (x.text ?? '').trim(),
    author: { handle: typeof x.author === 'string' ? x.author : x.author?.handle }, publishedAt: x.postedAt,
    engagement: { score: x.likes, comments: x.replies },
    provenance: prov({ tier: Tier.Native, adapter: 'tiktok', strategy: 'embedded', finalUrl: v.url }),
  }));
  const stats = [
    `**@${handle}**${v.author?.displayName && v.author.displayName !== handle ? ` (${v.author.displayName})` : ''}`,
    v.views !== undefined ? `${human(v.views)} views` : '',
    v.likes !== undefined ? `${human(v.likes)} likes` : '',
    v.comments !== undefined ? `${human(v.comments)} comments` : '',
    v.shares !== undefined ? `${human(v.shares)} shares` : '',
    v.durationSeconds ? `${v.durationSeconds} s` : '',
    v.postedAt?.slice(0, 10) ?? '',
  ].filter(Boolean).join(' · ');
  const body = [
    `# @${handle} on TikTok`,
    '',
    stats,
    '',
    v.text ? `## Caption\n\n${v.text.trim()}\n` : '',
    wantTranscript ? `## What is said\n\n${transcript || '_No speech transcript (music only, or none available)._'}\n` : '',
    comments.length ? `## Top comments\n\n${renderThread(comments)}` : '',
  ];
  return makeDoc({
    url: v.url,
    source: 'tiktok',
    nativeId: v.id,
    kind: 'video',
    title: `@${handle} on TikTok: "${truncate((v.text ?? '').replace(/\s+/g, ' '), 80)}"`,
    text: tidy(body.join('\n')),
    excerpt: v.text ? truncate(v.text.replace(/\s+/g, ' '), 280) : undefined,
    author: { handle, name: v.author?.displayName ?? undefined, url: `https://www.tiktok.com/@${handle}` },
    publishedAt: v.postedAt,
    engagement: { views: v.views, score: v.likes, comments: v.comments, shares: v.shares },
    media: [
      { type: 'video', url: v.url, durationSec: v.durationSeconds, transcript: transcript || undefined },
      ...(v.thumbnailUrl ? [{ type: 'image' as const, url: v.thumbnailUrl, alt: 'cover' }] : []),
    ],
    tags: v.hashtags ?? [],
    children: comments.length ? comments : undefined,
    extra: { via: 'monid', transcriptChars: transcript.length },
    provenance: prov({ tier: Tier.Native, adapter: 'tiktok', strategy: 'monid free social api', finalUrl: v.url, httpStatus: 200 }),
  });
}

async function profile(handle: string, ctx: AdapterContext, social: Social): Promise<Document> {
  const [p, list] = await Promise.all([
    social<Record<string, any>>(ctx, 'tiktok/profile', { handle }),
    social<{ videos?: TtVideo[] }>(ctx, 'tiktok/videos', { handle, limit: 10 }).catch(() => ({ videos: [] })),
  ]);
  const name = p?.displayName ?? p?.name ?? handle;
  const followers = p?.followers ?? p?.followerCount;
  const videos = list.videos ?? [];
  const lines = videos.map((v, i) =>
    `${i + 1}. [${truncate((v.text ?? '(no caption)').replace(/\s+/g, ' '), 100)}](${v.url})\n   ${human(v.views ?? 0)} views · ${human(v.likes ?? 0)} likes · ${human(v.comments ?? 0)} comments · ${v.postedAt?.slice(0, 10) ?? ''}`);
  const facts = [
    followers !== undefined ? `${human(followers)} followers` : '',
    p?.following !== undefined ? `${human(p.following)} following` : '',
    p?.likes !== undefined ? `${human(p.likes)} likes` : '',
    p?.videos !== undefined && typeof p.videos === 'number' ? `${human(p.videos)} videos` : '',
    p?.verified ? 'verified' : '',
  ].filter(Boolean).join(' · ');
  return makeDoc({
    url: `https://www.tiktok.com/@${handle}`,
    source: 'tiktok',
    kind: 'profile',
    title: `${name} (@${handle}) on TikTok`,
    text: tidy([`# ${name} (@${handle})`, '', facts, '', p?.bio ?? p?.description ?? p?.text ?? '', '', videos.length ? `## Latest videos\n\n${lines.join('\n')}` : ''].join('\n')),
    author: { handle, name, url: `https://www.tiktok.com/@${handle}`, followers },
    children: videos.map((v) => makeDoc({
      url: v.url, source: 'tiktok', nativeId: v.id, kind: 'video', title: truncate((v.text ?? '').replace(/\s+/g, ' '), 100), text: v.text ?? '',
      author: { handle }, publishedAt: v.postedAt, engagement: { views: v.views, score: v.likes, comments: v.comments, shares: v.shares },
      provenance: prov({ tier: Tier.Native, adapter: 'tiktok', strategy: 'listing', finalUrl: v.url }),
    })),
    extra: { via: 'monid' },
    provenance: prov({ tier: Tier.Native, adapter: 'tiktok', strategy: 'monid free social api', finalUrl: `https://www.tiktok.com/@${handle}`, httpStatus: 200 }),
  });
}

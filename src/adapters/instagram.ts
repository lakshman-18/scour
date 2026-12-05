import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { normDate, tidy } from '../core/extract.js';
import { Paused, Tier, type Adapter, type AdapterContext, type Document, type HealthReport } from '../core/types.js';
import { human, makeDoc, prov, truncate } from './_helpers.js';
import {
  ffmpegAvailable, fmtTime, grabFrames, mediaDuration, seekableStream, transcribeFile, whisperCommand, ytDlp, ytDlpCommand,
  type Frame, type Segment, type VideoInfo,
} from './video.js';

const exec = promisify(execFile);

/**
 * Instagram reels, videos and posts, read like a YouTube video: caption,
 * author and counts, what is said (local Whisper), what is written on screen
 * (key frames + OCR), and the frames themselves for a model to look at.
 *
 * Public posts work logged-out through yt-dlp. Posts Instagram only shows to
 * logged-in people (private, age-restricted) need a login the user made
 * themselves with `scour login instagram`; scour never logs in on its own and
 * does nothing to get around a refusal.
 */
export const instagramAdapter: Adapter = {
  name: 'instagram',
  priority: 50,

  match(url: URL): boolean {
    return /(^|\.)instagram\.com$/i.test(url.hostname) && !!postRef(url);
  },

  async fetch(url: URL, ctx: AdapterContext): Promise<Document> {
    const ref = postRef(url)!;
    const canonical = `https://www.instagram.com/${ref.kind === 'p' ? 'p' : 'reel'}/${ref.id}/`;
    const ao = (ctx.options.adapterOptions ?? {}) as { frames?: number; transcribe?: boolean; lang?: string };
    const wantTranscript = ctx.options.transcript !== false;
    const wantFrames = Math.min(Math.max(Number(ao.frames ?? 4), 0), 20);
    const errors: string[] = [];

    // A login the user saved themselves, handed to yt-dlp as a private cookies
    // file for this one call.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'scour-ig-'));
    let loggedIn = false;
    try {
      const extra: string[] = [];
      const { sessionForHost } = await import('../render/sessions.js');
      const session = await sessionForHost('www.instagram.com').catch(() => null);
      if (session) {
        try {
          const { exportSessionCookies } = await import('../render/browser.js');
          const file = path.join(tmp, 'cookies.txt');
          if (await exportSessionCookies({ key: session.key, dir: session.dir, channel: session.meta.channel }, 'https://www.instagram.com/', file)) {
            extra.push('--cookies', file);
            loggedIn = true;
          }
        } catch (e) {
          errors.push(`saved login: ${(e as Error).message}`);
        }
      }

      let raw: Record<string, any> | null = null;
      if (await ytDlpCommand()) {
        // Paced like a person, so the account is not flagged (see takeTurn).
        await takeTurn(loggedIn, ctx.log);
        try {
          raw = JSON.parse(await ytDlp(['-J', '--skip-download', ...extra, canonical], Math.max(ctx.options.timeoutMs, 90_000)));
        } catch (e) {
          errors.push(`yt-dlp: ${(e as Error).message.replace(/ See\s+https?:\S+.*$/s, '')}`);
        }
      } else errors.push('yt-dlp is not available (brew install yt-dlp, or have pipx or uv on PATH)');

      if (!raw) return await pageOnly(canonical, ref.id, ctx, errors, loggedIn);

      const items = itemsOf(raw);
      const author = raw.channel ?? raw.uploader_id ?? raw.uploader ?? items[0]?.raw.channel ?? 'unknown';
      const caption: string = (raw.description ?? items[0]?.raw.description ?? '').trim();
      const date = normDate(raw.timestamp ? raw.timestamp * 1000 : (raw.upload_date ?? items[0]?.raw.upload_date)?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'));
      const likes: number | undefined = raw.like_count ?? items[0]?.raw.like_count ?? undefined;
      const commentCount: number | undefined = raw.comment_count ?? items[0]?.raw.comment_count ?? undefined;
      const ff = await ffmpegAvailable();
      if (!ff) errors.push('frames and transcript: ffmpeg is not installed (brew install ffmpeg)');

      const sections: string[] = [];
      const frames: (Frame & { item: number })[] = [];
      const allSegments: Segment[] = [];
      let engine = '';
      let totalDuration = 0;
      let speechless = 0;

      for (const [i, it] of items.entries()) {
        const label = items.length > 1 ? `Slide ${i + 1}${it.isVideo ? ' (video)' : ' (photo)'}` : '';
        const out: string[] = [];
        if (it.isVideo && ff) {
          const stream = seekableStream(it.info);
          const duration = it.info.duration ?? (stream ? await mediaDuration(stream) : undefined);
          if (duration) totalDuration += duration;
          // What is said.
          if (wantTranscript) {
            const audioUrl = audioOf(it.info);
            if (!audioUrl) errors.push(`${label || 'video'}: no audio track`);
            else {
              const w = await whisperCommand(true);
              if (!w) errors.push('transcript: no local Whisper (pipx install mlx-whisper on Apple Silicon)');
              else {
                try {
                  const wav = path.join(tmp, `a${i}.wav`);
                  await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', audioUrl, '-vn', '-ac', '1', '-ar', '16000', '-y', wav], { timeout: 5 * 60_000 });
                  const t = await transcribeFile(wav, { lang: ao.lang, allowEphemeral: true, prompt: `${author}. ${caption}`.slice(0, 300) });
                  engine = t.engine;
                  if (isSpeechless(t.segments)) {
                    speechless++;
                    out.push('_No speech: music or sound only._');
                  } else {
                    allSegments.push(...t.segments);
                    out.push(t.segments.map((s) => `[${fmtTime(s.start)}] ${s.text.trim()}`).join('\n'));
                  }
                } catch (e) {
                  errors.push(`transcript: ${(e as Error).message.split('\n')[0]}`);
                }
              }
            }
          }
          // What is shown.
          if (wantFrames && stream) {
            // Asked for a number: that many. Otherwise about one every 6 s.
            const n = ao.frames !== undefined ? wantFrames : Math.min(wantFrames, Math.max(2, Math.ceil((duration ?? 30) / 6)));
            const times = Array.from({ length: n * 2 }, (_, k) => ({ at: ((duration ?? 30) * (k + 0.5)) / (n * 2), label }));
            const got = await grabFrames(stream, times, n).catch((e) => {
              errors.push(`frames: ${(e as Error).message}`);
              return [] as Frame[];
            });
            frames.push(...got.map((f) => ({ ...f, item: i })));
          } else if (wantFrames && !stream) errors.push(`${label || 'video'}: no video stream to take frames from`);
        } else if (!it.isVideo && it.image && ff) {
          const got = await grabFrames(it.image, [{ at: 0, label: label || 'photo' }], 1).catch(() => [] as Frame[]);
          frames.push(...got.map((f) => ({ ...f, item: i })));
        }
        if (out.length) sections.push(`${label ? `### ${label}\n\n` : ''}${out.join('\n\n')}`);
      }

      // Text on screen: OCR the frames, each line once, in order.
      const onScreen = await screenText(frames, tmp, errors);

      const comments = (raw.comments ?? []).filter((c: any) => c?.text).slice(0, 30);
      const isVideo = items.some((x) => x.isVideo);
      const stats = [
        `**@${author}**`,
        likes !== undefined ? `${human(likes)} likes` : '',
        commentCount !== undefined ? `${human(commentCount)} comments` : '',
        totalDuration ? `${Math.round(totalDuration)} s` : '',
        items.length > 1 ? `${items.length} slides` : '',
        date?.slice(0, 10) ?? '',
      ].filter(Boolean).join(' · ');
      const body = [
        `# @${author} on Instagram: ${isVideo ? (ref.kind === 'p' && items.length > 1 ? 'post' : 'reel') : 'post'}`,
        '',
        stats,
        '',
        caption ? `## Caption\n\n${caption}\n` : '',
        isVideo && wantTranscript
          ? `## What is said${engine ? ` (${engine}, on this machine)` : ''}\n\n${sections.length ? sections.join('\n\n') : '_No transcript._'}\n`
          : '',
        onScreen.length ? `## Text on screen\n\n${onScreen.map((l) => `- ${l.at !== undefined && isVideo ? `[${fmtTime(l.at)}] ` : ''}${l.text}`).join('\n')}\n` : '',
        frames.length
          ? `## Frames\n\n${frames.map((f, i) => `${i + 1}. ${f.label ? `${f.label}, ` : ''}${isVideo ? fmtTime(f.at) : 'image'}`).join('\n')}\n\n_The frame images are attached (MCP) or saved with --save-images._\n`
          : '',
        comments.length ? `## Comments\n\n${comments.map((c: any) => `- **${c.author ?? 'someone'}**${c.like_count ? ` (${human(c.like_count)} likes)` : ''}: ${String(c.text).replace(/\s+/g, ' ')}`).join('\n')}\n` : '',
      ];
      const plain = allSegments.map((s) => s.text).join(' ');

      return makeDoc({
        url: canonical,
        source: 'instagram',
        nativeId: ref.id,
        kind: isVideo ? 'video' : 'post',
        title: `@${author} on Instagram: "${truncate(caption.replace(/\s+/g, ' '), 80) || ref.id}"`,
        text: tidy(body.join('\n')),
        excerpt: truncate(caption.replace(/\s+/g, ' '), 280) || undefined,
        author: { name: author, url: `https://www.instagram.com/${author}/` },
        publishedAt: date,
        engagement: { score: likes, comments: commentCount },
        media: [
          ...(isVideo ? [{ type: 'video' as const, url: canonical, durationSec: totalDuration || undefined, transcript: plain || undefined }] : []),
          ...frames.map((f) => ({ type: 'image' as const, url: `data:${f.mimeType};base64,${f.data}`, alt: `${f.label ? `${f.label}: ` : ''}${isVideo ? `frame at ${fmtTime(f.at)}` : 'image'}` })),
        ],
        tags: [...caption.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]!).slice(0, 20),
        extra: {
          shortcode: ref.id,
          loggedIn: loggedIn || undefined,
          noSpeech: speechless > 0 && !plain ? true : undefined,
          onScreenText: onScreen.length ? onScreen : undefined,
          frames: frames.length ? frames.map((f) => ({ at: f.at, label: f.label })) : undefined,
          warnings: errors.length ? errors : undefined,
          degraded: (isVideo && wantTranscript && !plain && !speechless) || undefined,
        },
        provenance: prov({
          tier: Tier.Headless,
          adapter: 'instagram',
          strategy: `yt-dlp${loggedIn ? ' (saved login)' : ''}${engine ? ` + ${engine}` : ''}${frames.length ? ` + ${frames.length} frames` : ''}${onScreen.length ? ' + OCR' : ''}`,
          finalUrl: canonical,
          httpStatus: 200,
        }),
      });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  },

  async health(): Promise<HealthReport> {
    const [cmd, ffmpeg, whisper] = await Promise.all([ytDlpCommand(), ffmpegAvailable(), whisperCommand(false)]);
    return {
      adapter: 'instagram',
      status: cmd && ffmpeg ? 'ready' : 'degraded',
      detail: cmd
        ? `Public reels and posts without logging in: caption, author, counts, ${ffmpeg ? 'key frames and the text on them' : 'no frames (needs ffmpeg)'}, and what is said (${whisper ? whisper.cmd[0] : 'Whisper through pipx'}, on this machine). Private or age-restricted posts need \`scour login instagram\`.`
        : 'Needs yt-dlp to read reels.',
      fix: !cmd ? 'brew install yt-dlp (or have pipx or uv on PATH)' : !ffmpeg ? 'brew install ffmpeg' : undefined,
      capabilities: ['caption', 'counts', ...(cmd && ffmpeg ? ['transcript', 'key frames', 'on-screen text'] : [])],
    };
  },
};

// ---------------------------------------------------------------- pacing

/**
 * Instagram flags accounts that read like a bot: bursts, and many posts an
 * hour. Every request that reaches Instagram takes a turn here, across all
 * scour processes on this machine (a small log in ~/.scour). Cached reads
 * never get here, so re-reading is free.
 *
 * With a saved login: at most 20 an hour (SCOUR_IG_PER_HOUR), 15-30 s apart.
 * Logged-out: 60 an hour, 4-8 s apart (only the connection is at stake).
 * Over the hourly cap, scour stops and says when the next read is allowed
 * rather than waiting an hour.
 */
export interface Pace { perHour: number; gapMin: number; gapMax: number }
export function paceFor(loggedIn: boolean): Pace {
  const env = Number(process.env.SCOUR_IG_PER_HOUR);
  return loggedIn
    ? { perHour: env > 0 ? Math.min(env, 60) : 20, gapMin: 15_000, gapMax: 30_000 }
    : { perHour: 60, gapMin: 4_000, gapMax: 8_000 };
}

/** How long to wait before the next request, or the time it is allowed when the hour is used up. */
export function nextSlot(log: number[], now: number, pace: Pace, jitter = Math.random()): { waitMs: number } | { blockedUntil: number } {
  const hour = log.filter((t) => now - t < 3_600_000).sort((a, b) => a - b);
  if (hour.length >= pace.perHour) return { blockedUntil: hour[hour.length - pace.perHour]! + 3_600_000 };
  const last = hour.at(-1);
  const gap = pace.gapMin + (pace.gapMax - pace.gapMin) * jitter;
  return { waitMs: last === undefined ? 0 : Math.max(0, last + gap - now) };
}

let queue: Promise<unknown> = Promise.resolve();
async function takeTurn(loggedIn: boolean, log?: { info?: (m: string) => void }): Promise<void> {
  const turn = queue.then(async () => {
    const { configHome } = await import('../core/config.js');
    const file = path.join(configHome(), `instagram-pace${loggedIn ? '' : '-anon'}.json`);
    const read = async () => (JSON.parse(await fs.readFile(file, 'utf-8').catch(() => '[]')) as number[]).filter((t) => typeof t === 'number');
    const pace = paceFor(loggedIn);
    const slot = nextSlot(await read(), Date.now(), pace);
    if ('blockedUntil' in slot) {
      const at = new Date(slot.blockedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      throw new Paused(
        `Paused to protect your Instagram ${loggedIn ? 'account' : 'connection'}: ${pace.perHour} posts read in the last hour, the most scour allows. ` +
          `The next read is allowed at ${at}. Posts already read are cached and free to read again.`,
        slot.blockedUntil,
      );
    }
    if (slot.waitMs > 0) {
      log?.info?.(`instagram: waiting ${Math.round(slot.waitMs / 1000)} s between reads, so the account reads like a person`);
      await new Promise((r) => setTimeout(r, slot.waitMs));
    }
    const now = Date.now();
    const kept = (await read()).filter((t) => now - t < 3_600_000);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify([...kept, now]), { mode: 0o600 });
  });
  queue = turn.catch(() => {});
  return turn;
}

/** instagram.com/reel/<id>, /reels/<id>, /p/<id>, /tv/<id>, also behind a /<user>/ prefix. */
export function postRef(url: URL): { kind: 'reel' | 'p' | 'tv'; id: string } | null {
  const m = /^\/(?:[\w.]+\/)?(reels?|p|tv)\/([\w-]{5,})/.exec(url.pathname);
  if (!m) return null;
  return { kind: m[1] === 'p' ? 'p' : m[1] === 'tv' ? 'tv' : 'reel', id: m[2]! };
}

interface Item {
  raw: Record<string, any>;
  info: VideoInfo;
  isVideo: boolean;
  image?: string;
}

/** One reel, or each slide of a carousel. */
function itemsOf(raw: Record<string, any>): Item[] {
  const list: Record<string, any>[] = raw._type === 'playlist' && Array.isArray(raw.entries) ? raw.entries.filter(Boolean) : [raw];
  return list.map((r) => {
    const formats = (r.formats ?? []).filter((f: any) => f.url).map((f: any) => ({ url: f.url, height: f.height ?? undefined, ext: f.ext, vcodec: f.vcodec, acodec: f.acodec, protocol: f.protocol }));
    const isVideo = formats.some((f: any) => f.vcodec !== 'none' && (f.vcodec || f.ext === 'mp4'));
    const thumbs = (r.thumbnails ?? []).filter((t: any) => t.url).sort((a: any, b: any) => (b.width ?? 0) - (a.width ?? 0));
    return {
      raw: r,
      isVideo,
      image: thumbs[0]?.url ?? r.thumbnail,
      info: { id: r.id, duration: r.duration ?? undefined, chapters: [], heatmap: [], subtitles: {}, autoCaptions: {}, comments: [], formats },
    };
  });
}

/** The audio: Instagram's separate audio track, else the smallest file with sound. */
function audioOf(info: VideoInfo): string | undefined {
  const audioOnly = info.formats.find((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none');
  if (audioOnly) return audioOnly.url;
  const muxed = info.formats.filter((f) => f.acodec !== 'none' && /^https?$/.test(f.protocol ?? 'https'));
  return muxed[0]?.url;
}

/** Whisper writes "Thank you." over music; that is not speech. */
const FILLER = /^(thank you|thanks( for watching)?|you|bye|okay|music|applause|subtitles? by .*|\W*)[.!]*$/i;
export function isSpeechless(segments: Segment[]): boolean {
  const real = segments.map((s) => s.text.trim()).filter((t) => t && !FILLER.test(t) && !/^[♪\s.]+$/.test(t));
  return real.join(' ').split(/\s+/).filter(Boolean).length < 4;
}

/** OCR the frames; each distinct line once, at the first time it appears. */
async function screenText(frames: (Frame & { item: number })[], dir: string, errors: string[]): Promise<{ at?: number; slide?: number; text: string }[]> {
  if (!frames.length) return [];
  try {
    const { ocrImages } = await import('../video/media.js');
    const files: string[] = [];
    for (const [i, f] of frames.entries()) {
      const file = path.join(dir, `ocr${i}.jpg`);
      await fs.writeFile(file, Buffer.from(f.data, 'base64'));
      files.push(file);
    }
    const { results } = await ocrImages(files);
    const seen = new Set<string>();
    const out: { at?: number; slide?: number; text: string }[] = [];
    for (const [i, lines] of results.entries()) {
      for (const l of lines) {
        const text = l.text.trim();
        const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        if (key.length < 4 || /^\d+$/.test(key) || (l.conf ?? 1) < 0.4 || seen.has(key)) continue;
        // The same caption read slightly differently on another frame.
        if ([...seen].some((k) => dice(k, key) > 0.7)) continue;
        seen.add(key);
        out.push({ at: frames[i]!.at, slide: frames[i]!.item + 1, text });
      }
    }
    return out;
  } catch (e) {
    errors.push(`on-screen text: ${(e as Error).message.split('\n')[0]}`);
    return [];
  }
}

/** Letter-pair similarity, 0..1. */
export function dice(a: string, b: string): number {
  if (a === b) return 1;
  const pairs = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const p = s.slice(i, i + 2); m.set(p, (m.get(p) ?? 0) + 1); } return m; };
  const pa = pairs(a), pb = pairs(b);
  let both = 0;
  for (const [p, n] of pa) both += Math.min(n, pb.get(p) ?? 0);
  return (2 * both) / Math.max(1, a.length - 1 + b.length - 1);
}

/** yt-dlp got nothing: what the public page says (caption in its preview tags), plus why. */
async function pageOnly(canonical: string, id: string, ctx: AdapterContext, errors: string[], loggedIn: boolean): Promise<Document> {
  const why = errors.some((e) => /empty media response|login|log in|cookies/i.test(e))
    ? loggedIn
      ? 'Instagram would not show this post even with your saved login (it may be private to people you do not follow, or removed). Check the login with `scour login instagram`.'
      : 'Instagram only shows this post to people who are logged in. It may be age-restricted ("People under 22 can\'t see this content"), private, or removed. ' +
        'If you can see it in your own browser: run `scour login instagram` once (you log in yourself; scour reads with that login), or screen-record it and run `scour video <file>`.'
    : `Could not read this post: ${errors.join('; ')}`;
  let meta: { title?: string; description?: string; image?: string } = {};
  try {
    const res = await ctx.http.get(canonical, { timeoutMs: Math.min(ctx.options.timeoutMs, 20_000), retries: 0 });
    const $ = cheerio.load(res.body);
    const og = (p: string) => $(`meta[property="og:${p}"]`).attr('content')?.trim() || undefined;
    meta = { title: og('title'), description: og('description'), image: og('image') };
  } catch {
    // the page itself refused too
  }
  // Nothing public at all: say why plainly rather than fall back to the login wall.
  if (!meta.title && !meta.description) {
    return makeDoc({
      url: canonical,
      source: 'instagram',
      nativeId: id,
      kind: 'post',
      title: `Instagram post ${id} (not visible without logging in)`,
      text: `# Instagram post ${id}\n\n_${why}_\n`,
      extra: { shortcode: id, warnings: errors, degraded: true, needsLogin: true },
      provenance: prov({ tier: Tier.Native, adapter: 'instagram', strategy: 'refused logged-out', finalUrl: canonical, httpStatus: 200 }),
    });
  }
  // og:title reads: <name> on Instagram: "<caption>"
  const caption = /: "([\s\S]*)"\s*$/.exec(meta.title ?? '')?.[1] ?? meta.description ?? '';
  return makeDoc({
    url: canonical,
    source: 'instagram',
    nativeId: id,
    kind: 'post',
    title: meta.title ?? `Instagram post ${id}`,
    text: tidy([`# ${meta.title ?? `Instagram post ${id}`}`, '', caption ? `## Caption\n\n${caption}\n` : '', `_${why}_`].join('\n')),
    excerpt: truncate(caption.replace(/\s+/g, ' '), 280) || undefined,
    media: meta.image ? [{ type: 'image', url: meta.image, alt: 'preview image' }] : [],
    extra: { shortcode: id, warnings: errors, degraded: true, needsLogin: true },
    provenance: prov({ tier: Tier.Static, adapter: 'instagram', strategy: 'page preview tags only', finalUrl: canonical, httpStatus: 200 }),
  });
}

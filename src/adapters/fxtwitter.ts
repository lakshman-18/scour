import { normDate } from '../core/extract.js';
import { Tier, type AdapterContext, type Document } from '../core/types.js';
import { human, makeDoc, prov, truncate } from './_helpers.js';

/**
 * FxTwitter's public API (api.fxtwitter.com): a free, open-source service that
 * serves any public tweet as JSON, including the full body of long-form X
 * Articles. Used when X's own syndication CDN refuses (it has started answering
 * 403 to every request). No account, no key.
 */

interface FxMedia {
  type: 'photo' | 'video' | 'gif';
  url: string;
  thumbnail_url?: string;
  width?: number;
  height?: number;
  duration?: number;
  altText?: string;
}

interface DraftBlock {
  type: string;
  text: string;
  inlineStyleRanges?: { offset: number; length: number; style: string }[];
  entityRanges?: { key: number; offset: number; length: number }[];
}

interface DraftEntity {
  key: string;
  value: { type: string; data: Record<string, unknown> };
}

export interface FxArticle {
  id: string;
  title?: string;
  preview_text?: string;
  created_at?: string;
  cover_media?: { media_info?: { original_img_url?: string } };
  media_entities?: { media_id?: string; media_info?: { original_img_url?: string } }[];
  content?: { blocks?: DraftBlock[]; entityMap?: DraftEntity[] | Record<string, DraftEntity['value']> };
}

export interface FxTweet {
  url: string;
  id: string;
  text: string;
  raw_text?: { text: string; facets?: { type: string; original?: string; replacement?: string; display?: string }[] };
  author: { screen_name: string; name?: string; avatar_url?: string; verification?: { verified?: boolean } };
  replies?: number;
  retweets?: number;
  likes?: number;
  views?: number | null;
  created_at?: string;
  replying_to?: string | null;
  media?: { all?: FxMedia[] };
  quote?: FxTweet;
  article?: FxArticle | null;
  community_note?: { text?: string } | null;
}

export async function fxTweet(id: string, ctx: AdapterContext): Promise<FxTweet> {
  const res = await ctx.http.json<{ code: number; message: string; tweet?: FxTweet }>(
    `https://api.fxtwitter.com/i/status/${id}`,
    { timeoutMs: ctx.options.timeoutMs, retries: 1, headers: { Accept: 'application/json' } },
  );
  if (res.code !== 200 || !res.tweet) throw new Error(`fxtwitter: ${res.code} ${res.message}`);
  return res.tweet;
}

function entities(a: FxArticle): Map<string, DraftEntity['value']> {
  const em = a.content?.entityMap ?? [];
  return Array.isArray(em)
    ? new Map(em.map((e) => [String(e.key), e.value]))
    : new Map(Object.entries(em));
}

/** Bold / italic / code spans, applied right to left so offsets stay valid. */
function styled(b: DraftBlock): string {
  const marks: Record<string, string> = { Bold: '**', BOLD: '**', Italic: '_', ITALIC: '_', CODE: '`', Code: '`' };
  const chars = [...b.text];
  const spans = (b.inlineStyleRanges ?? [])
    .filter((r) => marks[r.style] && r.length > 0)
    .sort((x, y) => y.offset - x.offset);
  for (const r of spans) {
    const m = marks[r.style]!;
    const inner = chars.slice(r.offset, r.offset + r.length).join('');
    // Markdown emphasis can't start or end on whitespace: keep it outside the marks.
    const lead = /^\s*/.exec(inner)![0];
    const trail = /\s*$/.exec(inner)![0];
    const core = inner.trim();
    if (!core) continue;
    chars.splice(r.offset, r.length, `${lead}${m}${core}${m}${trail}`);
  }
  return chars.join('');
}

/** Render an article's Draft.js blocks as Markdown: headings, lists, quotes, code, images, embeds. */
export function articleMarkdown(a: FxArticle): string {
  const ents = entities(a);
  const images = new Map((a.media_entities ?? []).map((m) => [m.media_id, m.media_info?.original_img_url]));
  const out: string[] = [];
  let ordered = 0;
  for (const b of a.content?.blocks ?? []) {
    if (b.type !== 'ordered-list-item') ordered = 0;
    const text = styled(b).trim();
    switch (b.type) {
      case 'header-one': out.push(`## ${text}`); break;
      case 'header-two': out.push(`### ${text}`); break;
      case 'header-three': out.push(`#### ${text}`); break;
      case 'unordered-list-item': out.push(`- ${text}`); break;
      case 'ordered-list-item': out.push(`${++ordered}. ${text}`); break;
      case 'blockquote': out.push(`> ${text}`); break;
      case 'code-block': out.push('```\n' + b.text + '\n```'); break;
      case 'atomic': {
        for (const r of b.entityRanges ?? []) {
          const e = ents.get(String(r.key));
          if (!e) continue;
          if (e.type === 'DIVIDER') out.push('---');
          else if (e.type === 'MARKDOWN' && typeof e.data.markdown === 'string') out.push(e.data.markdown.trim());
          else if (e.type === 'TWEET' && e.data.tweetId) out.push(`> Embedded post: https://x.com/i/status/${e.data.tweetId}`);
          else if (e.type === 'MEDIA') {
            const items = (e.data.mediaItems as { mediaId?: string }[] | undefined) ?? [];
            for (const it of items) {
              const src = images.get(it.mediaId);
              if (src) out.push(`![image](${src})`);
            }
          } else if (e.type === 'LINK' && typeof e.data.url === 'string') out.push(e.data.url);
        }
        break;
      }
      default: if (text) out.push(text);
    }
  }
  // List items sit on consecutive lines; everything else is its own paragraph.
  return out
    .map((l, i) => (i > 0 && /^(- |\d+\. )/.test(l) && /^(- |\d+\. )/.test(out[i - 1]!) ? `\n${l}` : `\n\n${l}`))
    .join('')
    .trim();
}

function tweetText(t: FxTweet): string {
  // raw_text keeps t.co links; swap each for its real target, and drop media links (shown below).
  let s = t.raw_text?.text ?? t.text ?? '';
  for (const f of t.raw_text?.facets ?? []) {
    if (!f.original) continue;
    s = s.replace(f.original, f.type === 'media' ? '' : f.replacement ?? f.original);
  }
  return s.trim();
}

function media(t: FxTweet) {
  return (t.media?.all ?? []).map((m) => ({
    type: m.type === 'photo' ? ('image' as const) : m.type === 'gif' ? ('gif' as const) : ('video' as const),
    url: m.url,
    alt: m.altText,
    width: m.width,
    height: m.height,
    durationSec: m.duration ? Math.round(m.duration) : undefined,
  }));
}

/** A tweet (or the X Article it carries) as a Document. */
export function fxDoc(t: FxTweet): Document {
  const handle = t.author.screen_name;
  const verified = t.author.verification?.verified;
  const author = { handle, name: t.author.name, url: `https://x.com/${handle}`, avatar: t.author.avatar_url, verified };
  const engagement = { score: t.likes, comments: t.replies, shares: t.retweets, views: t.views ?? undefined };
  const publishedAt = normDate(t.created_at);
  const a = t.article;

  if (a?.content?.blocks?.length) {
    const url = `https://x.com/${handle}/article/${a.id}`;
    const cover = a.cover_media?.media_info?.original_img_url;
    const body = articleMarkdown(a);
    return makeDoc({
      url,
      source: 'twitter',
      nativeId: t.id,
      kind: 'article',
      title: a.title,
      text: `**@${handle}**${t.author.name ? ` (${t.author.name})` : ''}${verified ? ' ✓' : ''}\n\n${cover ? `![cover](${cover})\n\n` : ''}${body}`,
      excerpt: a.preview_text ? truncate(a.preview_text.replace(/\s+/g, ' '), 280) : undefined,
      author,
      publishedAt,
      engagement,
      media: [
        ...(cover ? [{ type: 'image' as const, url: cover }] : []),
        ...(a.media_entities ?? []).flatMap((m) => (m.media_info?.original_img_url ? [{ type: 'image' as const, url: m.media_info.original_img_url }] : [])),
      ],
      extra: { xArticle: true, tweetUrl: `https://x.com/${handle}/status/${t.id}` },
      provenance: prov({ tier: Tier.Native, adapter: 'twitter', strategy: 'fxtwitter api (article)', finalUrl: url, httpStatus: 200 }),
    });
  }

  const m = media(t);
  let body = tweetText(t);
  if (m.length) body += `\n\n${m.map((x) => `![${x.alt ?? x.type}](${x.url})`).join('\n')}`;
  if (t.quote) body += `\n\n> **Quoting @${t.quote.author.screen_name}:**\n> ${tweetText(t.quote).replace(/\n/g, '\n> ')}`;
  if (t.community_note?.text) body += `\n\n> **Community note:** ${t.community_note.text}`;
  const stats = `❤️ ${human(t.likes)} · 💬 ${human(t.replies)} · 🔁 ${human(t.retweets)}${t.views ? ` · 👁 ${human(t.views)}` : ''}`;
  const canonical = `https://x.com/${handle}/status/${t.id}`;
  const plain = tweetText(t).replace(/\s+/g, ' ');
  return makeDoc({
    url: canonical,
    source: 'twitter',
    nativeId: t.id,
    kind: 'post',
    title: truncate(plain, 90),
    text: `**@${handle}**${t.author.name ? ` (${t.author.name})` : ''}${verified ? ' ✓' : ''}\n\n${body}\n\n_${stats}_`,
    excerpt: truncate(plain, 280),
    author,
    publishedAt,
    engagement,
    media: m,
    extra: { replyTo: t.replying_to ?? undefined, quoted: t.quote?.id },
    provenance: prov({ tier: Tier.Native, adapter: 'twitter', strategy: 'fxtwitter api', finalUrl: canonical, httpStatus: 200 }),
  });
}

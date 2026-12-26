// Offline adapter tests against captured payload shapes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syndicationToken, tweetId, decodeEntities, xArticleId } from '../dist/adapters/twitter.js';
import { extractVideoId, vttToText } from '../dist/adapters/youtube.js';
import { parseFeed, discoverFeeds } from '../dist/adapters/rss.js';
import { parseCommentFragment } from '../dist/adapters/reddit.js';
import { isDdgChallenge } from '../dist/search/websearch.js';
import { parseNotify, payload, plain } from '../dist/workflows/notify.js';
import { parseLlmsTxt } from '../dist/workflows/map.js';

test('twitter: syndication token is deterministic and in the widget format', () => {
  const t = syndicationToken('1886192184808149383');
  assert.equal(t, syndicationToken('1886192184808149383'));
  assert.match(t, /^[1-9a-z]+$/, 'base-36 with zeros and dots stripped');
  // Adjacent 19-digit ids share one IEEE-754 double, exactly as in the widget,
  // so compare ids that differ in the significant digits.
  assert.notEqual(t, syndicationToken('1700000000000000000'));
});

test('twitter: tweet ids from every URL shape', () => {
  assert.equal(tweetId(new URL('https://x.com/a/status/123')), '123');
  assert.equal(tweetId(new URL('https://twitter.com/a/statuses/456/photo/1')), '456');
  assert.equal(tweetId(new URL('https://x.com/a')), null);
});

test('youtube: video ids from every URL shape', () => {
  assert.equal(extractVideoId(new URL('https://www.youtube.com/watch?v=zjkBMFhNj_g&t=10')), 'zjkBMFhNj_g');
  assert.equal(extractVideoId(new URL('https://youtu.be/zjkBMFhNj_g')), 'zjkBMFhNj_g');
  assert.equal(extractVideoId(new URL('https://www.youtube.com/shorts/abcDEF12345')), 'abcDEF12345');
  assert.equal(extractVideoId(new URL('https://www.youtube.com/embed/abcDEF12345')), 'abcDEF12345');
  assert.equal(extractVideoId(new URL('https://www.youtube.com/@channel')), null);
});

test('youtube: VTT parser drops timings, tags and rolling duplicates', () => {
  const vtt = `WEBVTT
Kind: captions
Language: en

00:00:00.000 --> 00:00:02.000 align:start position:0%
hi<00:00:00.500><c> everyone</c>

00:00:02.000 --> 00:00:02.010
hi everyone

00:00:02.010 --> 00:00:04.000
so today we talk
`;
  assert.equal(vttToText(vtt), 'hi everyone so today we talk');
});

test('rss: RSS 2.0 with content:encoded', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel><title>Blog</title><link>https://b.example</link><description>Words</description>
  <item><title>One</title><link>https://b.example/1</link><guid>g1</guid><pubDate>Tue, 01 Sep 2026 10:00:00 GMT</pubDate>
  <dc:creator>Ada</dc:creator><category>ai</category><content:encoded><![CDATA[<p>Hello <b>world</b></p>]]></content:encoded></item>
  </channel></rss>`;
  const d = parseFeed(xml, 'https://b.example/feed');
  assert.equal(d.kind, 'listing');
  assert.equal(d.title, 'Blog');
  assert.equal(d.children.length, 1);
  const item = d.children[0];
  assert.equal(item.id, 'rss:g1');
  assert.equal(item.url, 'https://b.example/1');
  assert.equal(item.author.name, 'Ada');
  assert.deepEqual(item.tags, ['ai']);
  assert.equal(item.publishedAt, '2026-09-01T10:00:00.000Z');
  assert.match(item.text, /Hello \*\*world\*\*/);
});

test('rss: Atom and JSON Feed', () => {
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><link rel="alternate" href="https://a.example"/>
    <entry><id>e1</id><title>E</title><link rel="alternate" href="https://a.example/e"/><updated>2026-01-01T00:00:00Z</updated><summary>s</summary></entry></feed>`;
  const a = parseFeed(atom, 'https://a.example/atom');
  assert.equal(a.extra.feedType, 'atom');
  assert.equal(a.children[0].url, 'https://a.example/e');

  const jf = JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'J', items: [{ id: '1', url: 'https://j.example/1', title: 'T', content_text: 'body' }] });
  const j = parseFeed(jf, 'https://j.example/feed.json');
  assert.equal(j.extra.feedType, 'jsonfeed');
  assert.equal(j.children[0].text, 'body');
});

test('rss: feed discovery from <link rel=alternate>, with conventional fallbacks', () => {
  const found = discoverFeeds('<link rel="alternate" type="application/rss+xml" href="/rss.xml">', 'https://s.example/post');
  assert.deepEqual(found, ['https://s.example/rss.xml']);
  assert.ok(discoverFeeds('<html></html>', 'https://s.example').includes('https://s.example/feed'));
});

test('reddit: comment fragment becomes a tree via parentid, with bodies by thingid', () => {
  const html = `
  <shreddit-comment thingid="t1_a" author="alice" score="10" depth="0" created="2026-10-02T10:00:00.000000+0000" permalink="/r/x/comments/p/comment/a/"></shreddit-comment>
  <div id="t1_a-comment-rtjson-content"><p>top level</p></div>
  <shreddit-comment thingid="t1_b" parentid="t1_a" author="bob" score="3" depth="1" permalink="/r/x/comments/p/comment/b/"></shreddit-comment>
  <div id="t1_b-comment-rtjson-content"><p>a reply</p></div>
  <shreddit-comment thingid="t1_c" author="carol" score="1" depth="0" permalink="/r/x/comments/p/comment/c/"></shreddit-comment>
  <div id="t1_c-comment-rtjson-content"><p>second root</p></div>`;
  const roots = parseCommentFragment(html);
  assert.equal(roots.length, 2);
  assert.equal(roots[0].author.handle, 'alice');
  assert.equal(roots[0].text, 'top level');
  assert.equal(roots[0].engagement.score, 10);
  assert.equal(roots[0].children[0].author.handle, 'bob');
  assert.equal(roots[0].children[0].text, 'a reply');
  assert.equal(roots[1].text, 'second root');
});

test('websearch: a DuckDuckGo CAPTCHA is recognised (so we back off instead of parsing junk)', () => {
  assert.equal(isDdgChallenge(202, ''), true);
  assert.equal(isDdgChallenge(200, '<p>Unfortunately, bots use DuckDuckGo too.</p>'), true);
  assert.equal(isDdgChallenge(200, '<a class="result-link" href="https://x">x</a>'), false);
});

test('twitter: HTML entities in tweet text are decoded (&amp; last, so "&amp;gt;" stays literal)', () => {
  assert.equal(decodeEntities('a &gt; b &amp; c &#39;d&#39; &amp;gt;'), "a > b & c 'd' &gt;");
});

test('notify: specs parse, secrets are redacted, http is refused for chat webhooks', () => {
  assert.equal(parseNotify('ntfy:my-topic').target, 'https://ntfy.sh/my-topic');
  assert.equal(parseNotify('macos').kind, 'macos');
  assert.equal(parseNotify('https://hooks.example/x/SECRET').kind, 'webhook');
  assert.doesNotMatch(parseNotify('slack:https://hooks.slack.com/services/T/B/SECRET').target, /SECRET/);
  assert.equal(parseNotify('telegram:-100123@123:ABC').target, 'chat -100123');
  assert.throws(() => parseNotify('slack:http://insecure.example/x'), /https/);
  assert.throws(() => parseNotify('pager:whatever'), /Unknown notify target/);
});

test('notify: payload and chat text summarise new items', () => {
  const r = {
    url: 'https://feed.example/rss', label: 'Feed', changed: true, kind: 'new-items', checkedAt: '2026-10-02T00:00:00Z',
    newItems: [{ id: 'rss:1', url: 'https://feed.example/1', title: 'First post', source: 'rss', kind: 'article', text: '' }],
    document: {},
  };
  const p = payload(r);
  assert.equal(p.event, 'scour.watch.changed');
  assert.equal(p.summary, 'Feed: 1 new item');
  assert.equal(p.newItems[0].title, 'First post');
  assert.match(plain(r, 'slack'), /<https:\/\/feed\.example\/1\|First post>/);
});

test('map: llms.txt links are parsed and resolved against the origin', () => {
  const links = parseLlmsTxt('# Docs\n- [Intro](/intro.md): start here\n- [API](https://d.example/api.md)', 'https://d.example');
  assert.deepEqual(links.map((l) => l.url), ['https://d.example/intro.md', 'https://d.example/api.md']);
  assert.equal(links[0].title, 'Intro');
});

test('websearch: site: operators become domain filters for APIs that need them', async () => {
  const { splitSiteOperators } = await import('../dist/search/websearch.js');
  assert.deepEqual(splitSiteOperators('site:x.com OpenAI dots'), { query: 'OpenAI dots', domains: ['x.com'] });
  assert.deepEqual(splitSiteOperators('rust site:https://github.com/rust-lang async'), { query: 'rust async', domains: ['github.com'] });
  assert.deepEqual(splitSiteOperators('no operators'), { query: 'no operators', domains: [] });
});

test('twitter: X Article ids from both URL shapes, and they route to the X adapter', async () => {
  assert.equal(xArticleId(new URL('https://x.com/i/article/2105277060478382207')), '2105277060478382207');
  assert.equal(xArticleId(new URL('https://x.com/monokern/article/2105277060478382207')), '2105277060478382207');
  assert.equal(xArticleId(new URL('https://x.com/monokern/status/2105277060478382207')), null);
  const { defaultRegistry } = await import('../dist/index.js');
  assert.equal(defaultRegistry().resolve(new URL('https://x.com/i/article/1')).name, 'twitter');
});

test('images: X media URLs are requested at a viewable size; other URLs pass through', async () => {
  const { viewableUrl } = await import('../dist/core/images.js');
  assert.equal(viewableUrl('https://pbs.twimg.com/media/HTjGOuZbwAAwUCA.jpg'), 'https://pbs.twimg.com/media/HTjGOuZbwAAwUCA?format=jpg&name=medium');
  assert.equal(viewableUrl('https://example.com/a.png'), 'https://example.com/a.png');
});

test('arxiv: ids from abs, pdf and versioned URLs', async () => {
  const { arxivId } = await import('../dist/adapters/arxiv.js');
  assert.equal(arxivId(new URL('https://arxiv.org/abs/1706.03762')), '1706.03762');
  assert.equal(arxivId(new URL('https://arxiv.org/pdf/1706.03762v7')), '1706.03762');
  assert.equal(arxivId(new URL('https://arxiv.org/pdf/2401.00001.pdf')), '2401.00001');
  assert.equal(arxivId(new URL('https://arxiv.org/abs/hep-th/9901001')), 'hep-th/9901001');
});

// ---------------------------------------------------------------- Instagram
import { postRef, isSpeechless, dice, instagramAdapter } from '../dist/adapters/instagram.js';

test('instagram: post links and what is not a post', () => {
  assert.deepEqual(postRef(new URL('https://www.instagram.com/reel/DXo-ME3j2iN/?igsh=x')), { kind: 'reel', id: 'DXo-ME3j2iN' });
  assert.deepEqual(postRef(new URL('https://instagram.com/reels/ABCdef123/')), { kind: 'reel', id: 'ABCdef123' });
  assert.deepEqual(postRef(new URL('https://www.instagram.com/p/C1x2y3z4/')), { kind: 'p', id: 'C1x2y3z4' });
  assert.deepEqual(postRef(new URL('https://www.instagram.com/some.user/reel/C1x2y3z4/')), { kind: 'reel', id: 'C1x2y3z4' });
  assert.equal(postRef(new URL('https://www.instagram.com/some.user/')), null);
  assert.equal(instagramAdapter.match(new URL('https://www.instagram.com/explore/')), false);
  assert.equal(instagramAdapter.match(new URL('https://www.instagram.com/tv/C1x2y3z4/')), true);
});

test('instagram: Whisper filler over music is not speech', () => {
  assert.equal(isSpeechless([{ start: 0, end: 14, text: 'Thank you.' }]), true);
  assert.equal(isSpeechless([{ start: 0, end: 3, text: '♪ ♪' }, { start: 3, end: 6, text: 'you' }]), true);
  assert.equal(isSpeechless([{ start: 0, end: 4, text: 'Here is how I plan my week in Notion' }]), false);
});

test('instagram: the same caption read twice by OCR counts once', () => {
  assert.ok(dice('didntthinknasawould', 'dichattthinknasawould') > 0.7);
  assert.ok(dice('callmenotlikethis', 'sciencenasagov') < 0.3);
});

import { nextSlot, paceFor } from '../dist/adapters/instagram.js';

test('instagram pacing: spaced reads, an hourly cap, and when the next read is allowed', () => {
  const pace = paceFor(true);
  assert.equal(pace.perHour, 20);
  const now = 10_000_000;
  assert.deepEqual(nextSlot([], now, pace, 0), { waitMs: 0 });
  // Read 5 s ago: wait out the rest of the 15-30 s gap.
  assert.deepEqual(nextSlot([now - 5_000], now, pace, 0), { waitMs: 10_000 });
  assert.deepEqual(nextSlot([now - 5_000], now, pace, 1), { waitMs: 25_000 });
  // 20 reads within the hour: blocked until the oldest of them is an hour old.
  const log = Array.from({ length: 20 }, (_, i) => now - 3_000_000 + i * 60_000);
  assert.deepEqual(nextSlot(log, now, pace), { blockedUntil: now - 3_000_000 + 3_600_000 });
  // Reads older than an hour do not count.
  assert.ok('waitMs' in nextSlot(log.map((t) => t - 3_600_000), now, pace));
  assert.equal(paceFor(false).perHour, 60);
});

// ---------------------------------------------------------------- Monid
import { usd, fetchable, monidRun } from '../dist/providers/monid.js';
import { Ledger } from '../dist/core/budget.js';

test('monid: amounts in dollars or micro-dollars', () => {
  assert.equal(usd({ value: 0.002, unit: 'credit' }), 0.002);
  assert.equal(usd({ value: 2000, unit: 'MICRO_DOLLAR' }), 0.002);
  assert.equal(usd(undefined), 0);
});

test('monid: never asked for local or private addresses', () => {
  assert.equal(fetchable(new URL('https://example.com/a')), true);
  for (const u of ['http://localhost:3000', 'http://127.0.0.1/', 'http://192.168.1.5/', 'http://10.0.0.2/', 'http://172.20.0.1/', 'http://169.254.169.254/latest', 'http://nas.local/', 'file:///etc/hosts']) {
    assert.equal(fetchable(new URL(u)), false, u);
  }
});

import { quotaCheck, nextUtcMidnight, SOCIAL_PER_HOUR, SOCIAL_PER_DAY } from '../dist/providers/social.js';
import { monidCommentTree } from '../dist/adapters/reddit.js';
import { tiktokRef, tiktokAdapter } from '../dist/adapters/tiktok.js';

test('free social quota: hourly and daily limits, Monid pauses, and when it frees up', () => {
  const now = Date.UTC(2026, 11, 8, 18, 0, 0);
  assert.equal(quotaCheck({ calls: [] }, now).ok, true);
  const hour = Array.from({ length: SOCIAL_PER_HOUR }, (_, i) => now - 3_000_000 + i * 1000);
  const h = quotaCheck({ calls: hour }, now);
  assert.equal(h.ok, false);
  assert.equal(h.until, hour[0] + 3_600_000);
  // Spread through the day (2 a minute, from midnight UTC), so only the daily cap bites.
  const day = Array.from({ length: SOCIAL_PER_DAY }, (_, i) => Date.UTC(2026, 11, 8, 0, 0, 0) + i * 30_000);
  const d = quotaCheck({ calls: day }, now);
  assert.equal(d.ok, false);
  assert.equal(d.until, nextUtcMidnight(now));
  // Yesterday's calls do not count today.
  assert.equal(quotaCheck({ calls: day.map((t) => t - 86_400_000) }, now).ok, true);
  assert.equal(quotaCheck({ calls: [], blockedUntil: now + 60_000, why: 'x' }, now).ok, false);
});

test('reddit via monid: flat comments become a thread', () => {
  const tree = monidCommentTree([
    { id: 'a', author: 'one', text: 'top', likes: 3, parentId: null, depth: 0 },
    { id: 'b', author: 'two', text: 'reply', likes: 1, parentId: 'a', depth: 1 },
    { id: 'c', author: { handle: 'three' }, text: 'second top', parentId: null },
    { id: 'd', author: 'four', text: 'reply to missing parent', parentId: 't1_zzz' },
  ], 'https://www.reddit.com/r/x/comments/1/');
  assert.equal(tree.length, 3);
  assert.equal(tree[0].children[0].text, 'reply');
  assert.equal(tree[1].author.handle, 'three');
});

test('tiktok: which links are videos, profiles or short links', () => {
  assert.deepEqual(tiktokRef(new URL('https://www.tiktok.com/@nasa/video/7665075736742530317?lang=en')), { kind: 'video', handle: 'nasa', id: '7665075736742530317' });
  assert.deepEqual(tiktokRef(new URL('https://www.tiktok.com/@nasa/photo/7716662698146073886')), { kind: 'video', handle: 'nasa', id: '7716662698146073886' });
  assert.deepEqual(tiktokRef(new URL('https://www.tiktok.com/@nasa')), { kind: 'profile', handle: 'nasa' });
  assert.deepEqual(tiktokRef(new URL('https://vm.tiktok.com/ZMabc123/')), { kind: 'short' });
  assert.equal(tiktokAdapter.match(new URL('https://www.tiktok.com/explore')), false);
});

test('monid: a paid endpoint is refused before it runs when the budget is $0', async () => {
  await assert.rejects(
    monidRun({ budget: new Ledger(0), log: { warn() {} } }, 'context.dev', '/web/scrape/markdown', { query: { url: 'https://example.com' } }, { estimateUsd: 0.002 }),
    /budget allows \$0\.0000/,
  );
});

test('fxtwitter: article blocks render as Markdown; tweets map to the syndication shape', async () => {
  const { articleMarkdown, fxDoc } = await import('../dist/adapters/fxtwitter.js');
  const { fromFx } = await import('../dist/adapters/twitter.js');
  const article = {
    id: '9', title: 'T',
    media_entities: [{ media_id: '55', media_info: { original_img_url: 'https://pbs.twimg.com/a.jpg' } }],
    content: {
      blocks: [
        { type: 'unstyled', text: 'Bold start then rest.', inlineStyleRanges: [{ offset: 0, length: 11, style: 'Bold' }], entityRanges: [] },
        { type: 'header-two', text: 'Section', entityRanges: [] },
        { type: 'ordered-list-item', text: 'one', entityRanges: [] },
        { type: 'ordered-list-item', text: 'two', entityRanges: [] },
        { type: 'atomic', text: ' ', entityRanges: [{ key: 0, offset: 0, length: 1 }] },
        { type: 'atomic', text: ' ', entityRanges: [{ key: 1, offset: 0, length: 1 }] },
        { type: 'atomic', text: ' ', entityRanges: [{ key: 2, offset: 0, length: 1 }] },
      ],
      entityMap: [
        { key: '0', value: { type: 'MARKDOWN', data: { markdown: '```js\nx()\n```' } } },
        { key: '1', value: { type: 'MEDIA', data: { mediaItems: [{ mediaId: '55' }] } } },
        { key: '2', value: { type: 'DIVIDER', data: {} } },
      ],
    },
  };
  const md = articleMarkdown(article);
  assert.match(md, /^\*\*Bold start\*\* then rest\./);
  assert.match(md, /### Section\n\n1\. one\n2\. two/);
  assert.match(md, /```js\nx\(\)\n```/);
  assert.match(md, /!\[image\]\(https:\/\/pbs\.twimg\.com\/a\.jpg\)/);
  assert.match(md, /---$/);

  const tweet = {
    url: 'https://x.com/a/status/1', id: '1', text: 'hi example.com',
    raw_text: { text: 'hi https://t.co/L https://t.co/M', facets: [
      { type: 'url', original: 'https://t.co/L', replacement: 'https://example.com', display: 'example.com' },
      { type: 'media', original: 'https://t.co/M' },
    ] },
    author: { screen_name: 'a', name: 'A', id: '42', verification: { verified: true } },
    likes: 5, replies: 2, created_at: 'Wed Sep 30 12:42:20 +0000 2026',
    media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/p.jpg', width: 10, height: 20 }] },
  };
  const s = fromFx(tweet);
  assert.equal(s.text, 'hi https://t.co/L', 'media link dropped, url link kept for expansion');
  assert.deepEqual(s.entities.urls[0], { url: 'https://t.co/L', expanded_url: 'https://example.com', display_url: 'example.com' });
  assert.equal(s.user.id_str, '42');
  assert.equal(s.photos.length, 1);
  const d = fxDoc({ ...tweet, article: { ...article, cover_media: undefined } });
  assert.equal(d.kind, 'article');
  assert.equal(d.url, 'https://x.com/a/article/9');
});

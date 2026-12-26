import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { guardDocument, warningText, type InjectionReport } from '../core/injection.js';

/** Local files get the same prompt-injection check as web pages. */
const guarded = <T extends Document>(d: T): T => (guardDocument(d), d);
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { Scour } from '../core/pipeline.js';
import { clip } from '../core/extract.js';
import { parseTier } from '../core/config.js';
import { batch } from '../workflows/batch.js';
import { crawl } from '../workflows/crawl.js';
import { watch } from '../workflows/watch.js';
import { extractStructured } from '../workflows/extract.js';
import { renderDocument, renderSearch } from '../cli/render.js';
import type { Document } from '../core/types.js';

/**
 * MCP server. Any agent that speaks MCP gets the whole engine as six tools.
 *
 * Tool outputs are Markdown, sized for a context window, with a one-line
 * provenance footer so the agent can see what each call cost.
 */
export async function startMcpServer(scour: Scour): Promise<void> {
  const server = new McpServer({ name: 'scour', version: '0.6.0' });
  const tierSchema = z.enum(['native', 'static', 'headless', 'paid']).optional()
    .describe('Cost ceiling. Default: headless (all free tiers). "paid" also needs a budget.');

  const footer = (d: Document): string =>
    `\n\n---\n_source: ${d.source} · tier: ${d.provenance.tierName} · ${d.provenance.elapsedMs}ms · $${d.provenance.costUsd.toFixed(4)}${d.provenance.cached ? ' · cached' : ''}_`;

  server.tool(
    'scour_read',
    'Read any URL and return clean Markdown. Handles Reddit threads, tweets, YouTube (with transcript), Instagram reels/posts, ' +
      'GitHub repos/issues/files, Hacker News, Stack Overflow, Wikipedia, RSS feeds and any normal web page. ' +
      'YouTube: timestamped transcript by chapter, most-replayed moments, top comments; images: N attaches N key frames so you ' +
      'can see slides, code and charts; lang picks/translates the transcript language. ' +
      'Instagram reels/posts: caption, counts, what is said (local Whisper), on-screen text and 4 key frames by default. ' +
      'Results are cached, so re-reading is free.',
    {
      url: z.string().describe('The URL to read, or the absolute path of a local document (PDF, Word, PowerPoint, Excel, EPUB, CSV, HTML, Markdown)'),
      focus: z.string().optional().describe('Keep only the parts of the page about this question (saves tokens on long pages)'),
      highlights: z.string().optional().describe(
        'Return only the exact sentences, table rows and code blocks that match this query, verbatim (quotable, far fewer tokens than focus)',
      ),
      lang: z.string().optional().describe('Videos: transcript language code (es, hi, fr…); YouTube translates if needed'),
      transcribe: z.boolean().optional().describe('Videos without captions: transcribe locally with Whisper (slower, free)'),
      comments: z.boolean().optional().describe('Include comments/replies (default true)'),
      max_tokens: z.number().int().positive().optional().describe('Clip the body to about this many tokens (default 8000)'),
      selector: z.string().optional().describe('Only extract this CSS selector'),
      max_tier: tierSchema,
      images: z.number().int().min(0).max(10).optional().describe(
        'Attach up to N images from the page so you can see them (charts, screenshots, diagrams, dashboards). ' +
          'Use when the images may carry information the text does not. Default 0.',
      ),
    },
    async ({ url, focus, highlights, lang, transcribe, comments, max_tokens, selector, max_tier, images }) => {
      const { isLocalFile, readLocalFile } = await import('../core/files.js');
      // Local files only as documents, never from hidden folders: requests can
      // come from a model that has been reading untrusted pages.
      const doc = (await isLocalFile(url))
        ? guarded(await readLocalFile(url, { restrict: true, lang, frames: images }))
        : await scour.get(url, {
            comments: comments ?? true,
            maxTier: max_tier ? parseTier(max_tier) : undefined,
            // For videos, "images" means key frames: what is on screen at the chapters and most replayed moments.
            adapterOptions: { selector, lang, transcribe, ...(images ? { frames: images } : {}) },
          });
      let focusNote = '';
      if (highlights) {
        const { highlightMarkdown } = await import('../core/focus.js');
        const h = highlightMarkdown(doc.text, highlights);
        if (h) {
          doc.text = h;
          focusNote = `\n\n_Highlights for "${highlights}": verbatim lines from the page._`;
        } else focusNote = `\n\n_Nothing matched "${highlights}"; this is the whole page._`;
      } else if (focus) {
        const { focusMarkdown } = await import('../core/focus.js');
        const f = focusMarkdown(doc.text, focus);
        if (f.kept) {
          doc.text = f.text;
          focusNote = `\n\n_Focused on "${focus}": kept ${f.kept} of ${f.total} sections._`;
        } else focusNote = `\n\n_Nothing matched "${focus}"; this is the whole page._`;
      }
      doc.text = clip(doc.text, max_tokens ?? 8000) + focusNote;
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: renderDocument(doc).replace(/\x1b\[[0-9;]*m/g, '') + footer(doc) },
      ];
      const available = (doc.media ?? []).filter((m) => m.type === 'image').length;
      if (images && images > 0) {
        const { fetchImages } = await import('../core/images.js');
        const r = await fetchImages(doc, { max: images, userAgent: scour.config.userAgent });
        r.images.forEach((img, i) => {
          // Video frames are data URLs: name them by their moment, not by their bytes.
          const label = img.url.startsWith('data:') ? (doc.media ?? []).find((m) => m.url === img.url)?.alt ?? 'frame' : img.url;
          content.push({ type: 'text', text: `Image ${i + 1} of ${r.images.length}: ${label}` });
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        });
        if (r.skipped.length) {
          content.push({ type: 'text', text: `Skipped ${r.skipped.length} image(s): ${r.skipped.map((x) => `${x.url.startsWith('data:') ? 'frame' : x.url} (${x.reason})`).join('; ')}` });
        }
      } else if (available > 0) {
        content.push({ type: 'text', text: `_This page has ${available} image(s). Call again with images: ${Math.min(available, 6)} to see them._` });
      }
      return { content };
    },
  );

  server.tool(
    'scour_search',
    'Search the web and platforms. With no source, searches Reddit, Hacker News, GitHub, YouTube, Stack Overflow, ' +
      'Wikipedia and the open web in parallel, drops off-topic hits and merges results. Use source to target one; ' +
      'source "twitter" finds indexed tweets without a login (popular posts, not real-time). Query operators: a word with ' +
      'inner capitals (ToolMark) matches only that spelling; "exact phrase"; -word leaves results out; from:handle reads one ' +
      'X account\'s latest posts directly (use it whenever the user names an account or asks about their own posts). ' +
      'Read the notes in the answer: they say what was hidden and why.',
    {
      query: z.string().describe('Words plus optional operators: ToolMark, "exact phrase", -word, from:handle'),
      source: z.string().optional().describe('One or more, comma-separated: reddit, hn, twitter, youtube, github, stackoverflow, wikipedia, bluesky, arxiv, npm, websearch. Omit for all.'),
      limit: z.number().int().min(1).max(50).optional(),
      sort: z.enum(['relevance', 'engagement', 'recent']).optional().describe('Default relevance'),
    },
    async ({ query, source, limit, sort }) => {
      const res = await scour.search(query, { source, limit: limit ?? 8, sort });
      return {
        content: [{
          type: 'text',
          text: `${res.results.length ? renderSearch(res.results).replace(/\x1b\[[0-9;]*m/g, '') : 'No results.'}` +
            `${res.notes?.length ? `\n\nNotes:\n${res.notes.map((n) => `- ${n}`).join('\n')}` : ''}` +
            `\n\n_${res.results.length} results via ${res.provenance.strategy} · ${res.provenance.elapsedMs}ms_`,
        }],
      };
    },
  );

  server.tool(
    'scour_research',
    'Research a question: searches the chosen sources, reads the best results in full, and returns one pack of ' +
      'numbered sources with their content. Answer from the pack and cite sources like [3]. Best first step for ' +
      '"what is X", "what are people saying about X", "compare X and Y".',
    {
      question: z.string(),
      sources: z.string().optional().describe('Comma-separated (reddit, hn, twitter, youtube, github, web, …). Default: all.'),
      limit: z.number().int().min(2).max(15).optional().describe('Documents to read in full (default 6)'),
    },
    async ({ question, sources, limit }) => {
      const { research } = await import('../workflows/research.js');
      const pack = await research(scour, question, { sources, limit: limit ?? 6, perDocTokens: 1200 });
      const note = pack.errors.length ? `\n\n_${pack.errors.length} result(s) could not be read._` : '';
      return { content: [{ type: 'text', text: `${pack.markdown}${note}\n\n_${pack.stats.read} sources · ${(pack.stats.elapsedMs / 1000).toFixed(1)}s · $${pack.stats.costUsd.toFixed(4)}_` }] };
    },
  );

  server.tool(
    'scour_insights',
    'Analyse what works for a topic on X (or reddit/hn/bluesky): which formats, opening styles, lengths and posting ' +
      'times get the most traction, top and rising posts, winning phrases and key accounts. Pass several topics to see ' +
      'which one is winning. Data accumulates each time a topic is checked, so momentum improves over time.',
    {
      topics: z.array(z.string()).min(1).max(6),
      sources: z.string().optional().describe('Comma-separated, default "x"'),
      refresh: z.boolean().optional().describe('Collect fresh data first (default true; skipped if checked <30 min ago)'),
    },
    async ({ topics, sources, refresh }) => {
      const { collect } = await import('../insights/collect.js');
      const { loadTopic } = await import('../insights/store.js');
      const { analyze, compareTopics } = await import('../insights/analyze.js');
      const { renderInsights, renderComparison } = await import('../insights/render.js');
      const src = (sources ?? 'x').replace(/\bx\b/g, 'twitter');
      const data = [];
      for (const t of topics) {
        const stored = await loadTopic(t, src);
        const stale = !stored?.topic.lastRunAt || Date.now() - Date.parse(stored.topic.lastRunAt) > 30 * 60_000;
        data.push(refresh !== false && stale ? { topic: t, posts: (await collect(scour, t, { sources: src })).posts } : { topic: t, posts: stored?.posts ?? [] });
      }
      const text = topics.length > 1 ? renderComparison(compareTopics(data)) : renderInsights(analyze(topics[0]!, data[0]!.posts));
      return { content: [{ type: 'text', text }] };
    },
  );

  server.tool(
    'scour_read_many',
    'Read several URLs in parallel. Partial failures are reported, not thrown.',
    {
      urls: z.array(z.string()).min(1).max(50),
      max_tokens_each: z.number().int().positive().optional().describe('Per-document clip (default 3000)'),
    },
    async ({ urls, max_tokens_each }) => {
      const res = await batch(scour, urls, { comments: false });
      const body = res.documents
        .map((d) => {
          const w = warningText(d.extra?.injection as InjectionReport | undefined, { max: 3 });
          return `## ${d.title ?? d.url}\n${d.url}\n\n${w ? `${w}\n\n` : ''}${clip(d.text, max_tokens_each ?? 3000)}`;
        })
        .join('\n\n---\n\n');
      const errs = res.errors.length ? `\n\n**Failed (${res.errors.length}):**\n${res.errors.map((e) => `- ${e.url}: ${e.error.split('\n')[0]}`).join('\n')}` : '';
      return { content: [{ type: 'text', text: `${body}${errs}\n\n_${res.stats.ok}/${res.stats.total} ok · ${res.stats.cached} cached · ${(res.stats.elapsedMs / 1000).toFixed(1)}s_` }] };
    },
  );

  server.tool(
    'scour_crawl',
    'Crawl a website breadth-first (sitemap-seeded when available) and return page summaries. Bounded by default.',
    {
      url: z.string(),
      depth: z.number().int().min(0).max(4).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      include: z.string().optional().describe('Only follow URLs matching this regex'),
    },
    async ({ url, depth, limit, include }) => {
      const res = await crawl(scour, url, {
        depth: depth ?? 1, limit: limit ?? 20,
        include: include ? new RegExp(include) : undefined,
      });
      const body = res.documents
        .map((d) => `- **${d.title ?? d.url}** — ${d.url}\n  ${(d.excerpt ?? d.text.slice(0, 200)).replace(/\s+/g, ' ')}`)
        .join('\n');
      return { content: [{ type: 'text', text: `${body}\n\n_${res.stats.visited} pages · ${res.errors.length} errors · ${(res.stats.elapsedMs / 1000).toFixed(1)}s_` }] };
    },
  );

  server.tool(
    'scour_screenshot',
    'See a web page as a browser renders it (layout, charts, visual state). Returns an image. ' +
      'Use when the visual matters; use scour_read for the text.',
    {
      url: z.string(),
      full_page: z.boolean().optional().describe('Capture the whole scrolling page (default: first screen)'),
      mobile: z.boolean().optional().describe('Emulate a phone'),
      selector: z.string().optional().describe('Capture only this element'),
    },
    async ({ url, full_page, mobile, selector }) => {
      const shot = await scour.screenshot(url, { fullPage: !!full_page, mobile: !!mobile, selector, format: 'jpeg', quality: 70 });
      return {
        content: [
          { type: 'text', text: `Screenshot of ${shot.url}${shot.title ? ` — ${shot.title}` : ''} (${Math.round(shot.data.length / 1024)} KB)` },
          { type: 'image', data: shot.data.toString('base64'), mimeType: shot.mimeType },
        ],
      };
    },
  );

  server.tool(
    'scour_monid',
    "Monid (monid.ai): hundreds of data tools (company/people enrichment, e-commerce prices, maps and reviews, " +
      'social platforms scour does not cover, finance, image/video/speech generation) through the user\'s own Monid key. ' +
      'Use only when scour_read/scour_search cannot do the job. action "find" lists endpoints and prices (free), ' +
      '"show" gives one endpoint\'s inputs (free), "run" executes it: free endpoints always run; paid ones only if their ' +
      'price fits max_cost_usd (default 0). Ask the user before passing a max_cost_usd above 0: it spends their money.',
    {
      action: z.enum(['find', 'show', 'run']),
      need: z.string().optional().describe('find: what you need, in a few words ("linkedin company profile")'),
      free_only: z.boolean().optional().describe('find: only free endpoints'),
      provider: z.string().optional().describe('show/run: provider slug from find'),
      endpoint: z.string().optional().describe('show/run: endpoint path from find, e.g. /free/fetch'),
      body: z.record(z.any()).optional().describe('run: body input, per show'),
      query: z.record(z.any()).optional().describe('run: query parameters, per show'),
      path: z.record(z.any()).optional().describe('run: path parameters, per show'),
      max_cost_usd: z.number().min(0).max(5).optional().describe('run: most this call may spend. Default 0 = free endpoints only'),
    },
    async ({ action, need, free_only, provider, endpoint, body, query, path, max_cost_usd }) => {
      const m = await import('../providers/monid.js');
      const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
      if (!(await m.monidReady())) return text('Monid is not set up on this machine (needs the monid CLI and a key: `monid keys add -k <key> -l main`).');
      if (action === 'find') {
        if (!need) return text('find needs `need`.');
        return text(await m.monidFindText(need, { freeOnly: free_only }));
      }
      if (!provider || !endpoint) return text(`${action} needs provider and endpoint (from find).`);
      if (action === 'show') return text(await m.monidShowText(provider, endpoint));
      const { Ledger } = await import('../core/budget.js');
      const ledger = new Ledger(max_cost_usd ?? 0);
      const log = { debug() {}, info() {}, warn() {}, error() {} } as never;
      const r = await m.monidRunText({ budget: ledger, log }, provider, endpoint, { body, query, path }, 25_000);
      return text(r.text);
    },
  );

  server.tool(
    'scour_map',
    "List a website's URLs from its sitemap, llms.txt and page links without fetching them. " +
      'Use before crawling to find the right pages; pass search to filter by keyword.',
    {
      url: z.string(),
      search: z.string().optional().describe('Only URLs whose address or title contains this'),
      limit: z.number().int().min(1).max(5000).optional(),
    },
    async ({ url, search, limit }) => {
      const { map } = await import('../workflows/map.js');
      const r = await map(scour, url, { search, limit: limit ?? 200 });
      const lines = r.links.map((l) => `- ${l.title ? `${l.title} — ` : ''}${l.url}`);
      return {
        content: [{
          type: 'text',
          text: `${lines.join('\n')}\n\n_${r.links.length} URLs · sitemap ${r.stats.sitemap}, llms.txt ${r.stats.llmsTxt}, page ${r.stats.page} · ${r.stats.elapsedMs}ms_`,
        }],
      };
    },
  );

  server.tool(
    'scour_watch',
    'Check a URL, or a search topic, for changes since the last check. Feeds, listings and topics return only NEW items. ' +
      'The first call establishes a baseline.',
    {
      url: z.string().optional().describe('Page or feed to watch'),
      search: z.string().optional().describe('Or: a topic to watch; reports results that never appeared before'),
      sources: z.string().optional().describe('With search: comma-separated sources (default all)'),
      label: z.string().optional(),
    },
    async ({ url, search, sources, label }) => {
      if (!url && !search) throw new Error('Give a url or a search topic');
      const { watchSearch } = await import('../workflows/watch.js');
      const r = search ? await watchSearch(scour, search, { sources, label }) : await watch(scour, url!, { label });
      let text: string;
      if (r.kind === 'first-run') text = `Baseline recorded for ${search ? `“${search}”` : r.url} (${r.document.children?.length ?? 0} current items). Call again later to see what's new.`;
      else if (!r.changed) text = `No changes since ${r.previousSeenAt}.`;
      else if (r.newItems.length) {
        text = `${r.newItems.length} new item(s) since ${r.previousSeenAt}:\n\n` +
          r.newItems.map((n) => `- **${n.title ?? n.id}** — ${n.url}${n.excerpt ? `\n  ${n.excerpt}` : ''}`).join('\n');
      } else text = `Content changed since ${r.previousSeenAt}:\n\n\`\`\`diff\n${r.diff}\n\`\`\``;
      return { content: [{ type: 'text', text }] };
    },
  );

  server.tool(
    'scour_extract',
    'Extract structured data from a page. Easiest: pass examples, values you can see on the page ' +
      '(e.g. ["title=Red mug", "price=$12"]); scour finds every similar item and returns the selectors it learned. ' +
      'Or pass fields (name → CSS selector, "@attr" reads an attribute, e.g. "a@href") with an optional list selector. ' +
      'Deterministic and free.',
    {
      url: z.string(),
      examples: z.array(z.string()).optional().describe('Values visible on the page, optionally named: "title=Some headline"'),
      fields: z.record(z.string()).optional(),
      list: z.string().optional(),
    },
    async ({ url, examples, fields, list }) => {
      if (examples?.length) {
        const { learn } = await import('../workflows/learn.js');
        const r = await learn(scour, url, examples);
        const body = { url, learned: { list: r.rule.list, fields: r.rule.fields }, notFound: r.missing, count: r.records.length, records: r.records.slice(0, 200) };
        return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
      }
      if (!fields) return { content: [{ type: 'text', text: 'Pass examples (values seen on the page) or fields (CSS selectors).' }], isError: true };
      const res = await extractStructured(scour, url, { fields, list });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    },
  );

  server.tool(
    'scour_video',
    'Watch any video like a person would: screen recordings, app walkthroughs, onboarding flows, product demos. ' +
      'Returns every step with its result (clicked "Sign up" → showed error "…"; typed "…" into "Email"; scrolled; opened a dialog; ' +
      'loading 1.6 s), each marked seen/read/inferred, plus a Mermaid flow, what is on each screen, steps to do it again, what the ' +
      'narrator said, and pictures with the clicked element boxed. Use for "what does this recording show", "write a test plan / bug ' +
      'report / automation from this video". Takes a local file path or a video link (Loom, Vimeo, X, YouTube, .mp4).',
    {
      source: z.string().describe('Absolute path to a video file, or a video URL'),
      images: z.number().int().min(0).max(16).optional().describe('Pictures to attach: an overview of the screens, then key steps with the clicked element boxed (default 8)'),
      narration: z.boolean().optional().describe('Transcribe the audio (default true)'),
    },
    async ({ source, images, narration }) => {
      const { isLocalFile, resolvePath } = await import('../core/files.js');
      const local = await isLocalFile(source);
      if (local && !/\.(mp4|m4v|mov|mkv|webm|avi)$/i.test(source)) {
        return { content: [{ type: 'text', text: 'scour_video reads video files (.mp4, .mov, .mkv, .webm, .m4v, .avi) or video links.' }], isError: true };
      }
      if (local && resolvePath(source).split('/').some((seg) => seg.startsWith('.') && seg.length > 1)) {
        return { content: [{ type: 'text', text: 'Files in hidden folders are not read this way.' }], isError: true };
      }
      const { videoDocument } = await import('../video/document.js');
      const doc = await videoDocument(local ? resolvePath(source) : source, { images: images ?? 8, narration });
      const w = warningText(guardDocument(doc));
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [{ type: 'text', text: w ? `${w}\n\n${doc.text}` : doc.text }];
      for (const m of (doc.media ?? []).filter((x) => x.url.startsWith('data:'))) {
        content.push({ type: 'text', text: m.alt ?? 'frame' });
        content.push({ type: 'image', mimeType: 'image/jpeg', data: m.url.split(',')[1]! });
      }
      return { content };
    },
  );

  server.tool(
    'scour_youtube',
    'YouTube creator tools. scour measures and scores; you write the scripts, titles, replies and plans from the result. ' +
      'Actions: hook (score opening lines; input = lines), title (lint title + thumbnail; input = title, thumbnail), ' +
      'chapters (propose from topic shifts, or check: input = video URL/file, check = chapter list), edit (dead air, fillers, retakes), ' +
      'shorts (best clips by replay data), comments (triage + what to pin), outliers (niche videos vs their channel median; input = topic), ' +
      'keywords (YouTube autocomplete demand; input = topic), retention (Studio CSV text in csv, optional video URL in input), ' +
      'audit (channel URL: hits, misses, title patterns).',
    {
      action: z.enum(['hook', 'title', 'chapters', 'edit', 'shorts', 'comments', 'outliers', 'keywords', 'retention', 'audit']),
      input: z.string().describe('Video URL or local file, channel URL, topic, or the text to score, depending on the action'),
      thumbnail: z.string().optional(),
      check: z.string().optional(),
      csv: z.string().optional(),
      n: z.number().int().positive().optional(),
    },
    async (args) => {
      const { creatorReport } = await import('../youtube/report.js');
      const r = await creatorReport(scour, args);
      return { content: [{ type: 'text', text: r.markdown }] };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    await scour.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

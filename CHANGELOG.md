# Changelog

## Unreleased

- **Prompt-injection warning.** Every page scour returns (web, tweets, Reddit, local files, cached copies) is
  checked for text aimed at the AI reading it. That means instruction overrides, messages addressed to AIs,
  fake system or developer prompts, chat control tags, requests to send secrets or data somewhere, image links
  that leak data, and orders to hide things from the user. Instructions hidden with invisible Unicode tag
  characters, zero-width characters, or invisible HTML (`display:none`, zero-size text, screen-reader-only,
  off-screen) are removed and quoted in the warning. Flag emoji that use the same characters are kept.
  - The warning shows at the top of CLI and MCP output, in research packs and `scour_read_many`, in JSON as
    `extra.injection`, and in the Firecrawl API as `metadata.scourPromptInjection` plus `warning`.
  - `checkPromptInjection: true` fails the request with HTTP 403 `SCRAPE_PROMPT_INJECTION_DETECTED`, like
    Firecrawl. Matches inside code examples don't count.
  - No false alarms on the 181 ordinary pages of the Scrapinghub benchmark. Pages about prompt injection are
    labelled as likely quoting examples.

- **X works again without an account.** X's syndication CDN now answers 403 to every request, which broke tweet
  reads, X Articles (only the t.co link came back) and X search. scour now falls back to FxTwitter's free public
  API, which also returns the full body of X Articles: headings, lists, code blocks, images and embedded posts.
- **Highlights** (`--highlights "<query>"`, MCP `highlights`, Firecrawl `{type:"highlights", query, maxCharacters}`):
  returns only the exact sentences, table rows and code blocks that answer a query, verbatim. Sentences that were
  apart on the page are marked with "…". Firecrawl does this with a paid LLM call; scour uses BM25, for free.
- **Cleaner article text.** Link-heavy blocks that Readability keeps (menus, "more stories", footer links) are now
  pruned, as are page-furniture lines ("Image 3 of 13", "Advertisement", "Click To Tweet"). Code blocks are never
  touched. On the Scrapinghub article-extraction benchmark (181 pages) F1 went from 0.947 to 0.951. That is above
  Readability alone (0.947) and Defuddle (0.925), and close to Trafilatura (0.958).
- Sites that serve their own Markdown no longer end with their site map ("Site Navigation" plus lists of links).
- **Reddit via Monid:** comments are requested 25 at a time, Monid's new maximum. Asking for 50 was being rejected,
  which sent every thread to the fallback route with no comments.
- Minor dependency updates.

- **Monid's free social API for Reddit, TikTok and YouTube**, chosen by a side-by-side test.
  - **Reddit:** read through Monid first (score, upvote ratio, threaded comments, subreddit listings, search). scour's
    own routes take over once the quota is used up or Monid fails.
  - **TikTok:** new reader for videos (caption, counts, transcript, top comments), profiles with their latest videos,
    and `--source tiktok` search.
  - **YouTube:** scour's own route stays first because it is faster and richer. Monid's transcript and comments are
    the backup when YouTube blocks scour.
  - **Quota:** shared across processes, stopping just under Monid's 50 calls an hour and 200 a day (reset 00:00
    UTC). A rate-limit answer pauses the route. Only /free/ endpoints are called, and if one ever reports a charge,
    the route turns off for the day.
- **Monid as the last rung** (optional; needs the `monid` CLI and your own key).
  - **Pages:** once every free scour route has failed, scour tries Monid's free fetcher, then, only with
    `--max-tier paid` and a `--max-cost` budget, a rendering scraper.
  - **Search:** Monid's free search comes after Tavily and Brave and before DuckDuckGo.
  - **New commands:** `scour monid status|find|show|run` and the `scour_monid` MCP tool. Paid endpoints are refused
    before they run unless their price fits the budget, and every charge goes into scour's ledger.
  - **Limits:** local and private addresses are never sent to Monid. `SCOUR_MONID=off` turns it off.
- **Instagram reels and posts** (`scour get <link>`, `scour_read`): read like a YouTube video, without an account.
  - Returns the caption, author, date, likes and comment count, what is said (local Whisper; music-only reels say so
    instead of printing Whisper's "Thank you."), the text on screen (key frames + OCR, near-duplicate readings merged),
    the frames themselves, and the first comments when Instagram shows them.
  - Carousels are read slide by slide.
  - Posts Instagram hides from logged-out visitors (private, age-restricted) get a plain explanation. They work with a
    login you make yourself (`scour login instagram`), which is passed to yt-dlp for that one call as a private cookies
    file and then deleted.
- **Instagram pacing, to keep the account safe.** Every read that reaches Instagram waits its turn, across all scour
  processes on the machine. With a saved login, reads are at most 20 an hour (`SCOUR_IG_PER_HOUR`, up to 60) and
  15–30 s apart, with random spacing. Logged out, they are at most 60 an hour and 4–8 s apart. Over the hourly cap,
  scour stops, says when the next read is allowed, and does not reach Instagram another way (the general web reader is
  not tried). Cached reads are free.
- `--frames N` on an Instagram reel gives N frames, even for short reels.
- Frames work on sites that only offer large video sizes.

## 0.6.0

- **Understand any video** (`scour video`, the `scour_video` MCP tool, and `scour get` on a video file): scour
  watches the whole screen recording and writes down every step with its result. That covers clicks, typing
  (password fields reported as hidden), scrolls and bounces, dialogs, errors, short notices and loading waits, each
  marked as seen, read or inferred.
  - The pointer is learnt from clear sightings and then found by its shape (normalised correlation over the cursor
    and its outline). This works over any colour, while the screen changes, and for see-through cursors.
  - On-screen text is classified from its pixels (button, input, tab, value, error, title). Labels the cursor covers
    are repaired.
  - The report adds a Mermaid flow, a screen inventory, the waits, steps to do it again, and annotated pictures.
  - Checked against a Playwright-recorded ground truth (`npm run bench:video`): 16 of 16 steps on four separate
    recordings.
  - Works on files and on Loom, Vimeo, X and YouTube links.

- **Fixes from a live check of every route:**
  - **X articles:** they were returning only an embedded post after X's page redesign; scour now reads the article body.
  - **Reddit:**
    - backs off and retries when it rate-limits;
    - says so clearly, with `scour login reddit` as the way through;
    - no longer returns Reddit's "Prove your humanity" wall as page content.
  - **Bot-check walls in general:** detected even behind large inline logos.
  - **YouTube:** yt-dlp runs with Node as its JavaScript runtime and with the `[default]` extras, as YouTube now requires.
  - **PDFs:** pdf.js font warnings no longer leak into the output.
  - **macOS file names:** screenshot and recording names (with their hidden narrow space before AM/PM) open when typed with a normal space.
- **Screen recordings of a desktop:**
  - the menu bar, clock and Dock badges are left out;
  - each moment is named after the front window;
  - drag-and-drop is a step ("dragged "report.md" → dropped at …");
  - the macOS screenshot toolbar is recognised;
  - an app's red accent colour is no longer mistaken for an error.
- **Respecting site rules:**
  - `crawl` reads Cloudflare Content Signals in robots.txt and won't crawl a site that says `ai-input=no`;
  - pay-per-crawl pages (HTTP 402) are reported as paid, and scour never pays.

- Requires Node.js 22.19 or newer (Node 20 reached end of life in April 2026; commander 15 and undici 8 need 22).
- Dependencies updated: TypeScript 7, commander 15, undici 8, @types/node 26, MCP SDK 1.32, Readability 0.6,
  Playwright 1.64; CI actions v7.

## 0.5.0

Videos you can actually understand, with ideas from youtube-transcript-api, youtube-digest, faster-whisper and
video-understanding-skill, all free and local:

- YouTube transcripts grouped by the video's chapters, in ~45-second paragraphs that link to their moment
- Chapters, "most replayed" moments (YouTube's heatmap), likes, subscribers and the top comments with replies,
  from one yt-dlp call
- `--lang es`: captions in another language, or YouTube's auto-translation; if YouTube refuses, the original
  transcript with a note
- Sponsor reads, self-promotion and "like and subscribe" segments cut from transcripts using SponsorBlock
  (`--keep-sponsors` keeps them)
- `--frames N` / `scour_read images: N`: key frames at chapter starts, most replayed moments and evenly between,
  grabbed with ffmpeg straight from the stream (no download), duplicate slides dropped; Claude sees them as images
- `--transcribe`: videos without captions are transcribed locally with Whisper (MLX Whisper, faster-whisper,
  OpenAI Whisper or whisper.cpp; run through pipx if none is installed)
- Local audio and video files (`scour get ./meeting.m4a`) transcribed on your machine, with frames for video
- Reads missing parts because of a refusal or rate limit are no longer cached
- Whisper accuracy: large-v3-turbo on Apple Silicon (as fast as "small" there), and the video's title, channel and
  chapter names passed as vocabulary, so names and jargon come out right
- Translation that always works: when YouTube refuses to translate, the transcript is translated on your machine
  with Argos Translate (open source, offline), timestamps kept
- YouTube creator tools, `scour yt …` and the `scour_youtube` MCP tool (ideas from youtube-agent-skill):
  outliers vs each channel's median, search-box keywords, channel audit, hook scoring, title/thumbnail lint,
  chapters from topic shifts plus YouTube's rules, Shorts ranked by replay data, edit decision lists
  (dead air, fillers, retakes), comment triage with a pin pick, and Studio retention analysis

## 0.4.0

Ideas taken from the most popular open-source scrapers, built the scour way (free, local, no model needed):

**New**
- Files → Markdown (MarkItDown): PowerPoint (tables, charts as data, image alt text, speaker notes), Excel (every
  sheet), EPUB and CSV/TSV, alongside PDF and Word; from the web, from GitHub repos, or local files
  (`scour get ./deck.pptx`, and `scour_read` with a path, documents only)
- Extract by example (AutoScraper): `scour extract URL -e "a value you see"` finds every similar item and prints the
  selectors it learned; `-e name=value` for several fields; `--csv`; `scour_extract` takes `examples`
- Self-repairing rules (Scrapling): `--save name` / `--rule name`; when the site's layout changes, items are
  relocated by similarity to fingerprints of what was learned, and the rule is updated
- Focused Markdown (Crawl4AI's fit markdown): `scour get --focus "question"` and `scour_read focus` keep only the
  sections about the question (BM25); research packs focus each long source on the question automatically
- Page actions (Firecrawl): `-a wait:… click:… write:… press:… scroll screenshot js:…`, and Firecrawl's `actions`
  on `/v1|v2/scrape`, with screenshots and script results returned
- AutoThrottle (Scrapy): 429/503 slows that host, honouring Retry-After; normal answers speed it back up
- Resumable crawls (Crawlee): `scour crawl --state file`
- X: reading a post includes the author's whole thread (via Thread Reader App) and says how many replies need a login
- Optional saved logins: `scour login <site>` / `scour logout`; sessions are never used by a server other
  machines can reach

**Fixes**
- GitHub repo reads include the README again (vendor content types with a charset are text)
- Documents stored in GitHub repos convert to Markdown instead of showing as code

## 0.3.0

**New**
- Trend and pattern insights: `scour track` and `scour insights` (plus the `scour_insights` MCP tool) find which
  formats, opening styles, lengths and posting times get traction on X, the top and rising posts, phrases that
  recur in the best posts, key accounts, and which of several topics is winning over the last 7 days
- Free momentum tracking: recent X posts are re-checked on every run via the syndication endpoint
- Background service with a daily digest: `scour service install|status|tick|digest|logs|uninstall`
  (macOS LaunchAgent; crontab line elsewhere)
- Local web app: `scour ui` with Read, Search, Research, Watch, Insights (charts) and Status views
- Search freshness (`time_range` for Tavily, `freshness` for Brave) used by topic collection
- Accurate search: query operators that work the same on every source. A word with inner capitals (`ToolMark`)
  matches only that spelling, `"exact phrase"`, `-word` leaves results out, `from:handle` keeps one account.
  Results are filtered before trimming to the limit, X results must actually mention the query, and every answer
  says what it hid and why (CLI, web app and MCP)
- X accounts read directly with no login: `scour get x.com/handle` and `from:handle` use the public
  embedded-timeline feed (followers, reposts and quotes included). Accounts named after the query (@ToolmarkAI for
  "ToolMark") are read automatically
- Your own posts: `scour me x <handle or post link>` adds your recent posts to every X search;
  `scour import x-archive <zip>` makes your whole X history searchable, offline and free
- Route problems (a rate limit, an engine cooling down) are reported as notes instead of silently returning less

**Security**
- The local server refuses requests whose Host is not loopback (DNS rebinding) and cross-origin requests (CSRF);
  the web app ships a strict Content-Security-Policy and sanitises all scraped content

## 0.2.0

**New**
- `scour research`: search → rank by phrase-aware relevance → read in full → one numbered, cited
  Markdown pack (also the `scour_research` MCP tool)
- Topic watch: `scour watch --search "topic" -s reddit,hn,x` alerts on new, on-topic results only
- Documents: PDF and Word files convert locally to Markdown
- Screenshots: `scour screenshot`, the `scour_screenshot` MCP tool, and the Firecrawl `screenshot` format
- Images: `scour_read` with `images: N` lets the model see a page's charts and screenshots;
  `--save-images` downloads them
- Structured data: schema.org facts (price, stock, rating, recipes, events, jobs) from JSON-LD,
  shown under the text and via `scour get --structured`
- Platforms: Bluesky, arXiv (full paper text), npm, PyPI; X Articles read in full from the article
  link or the tweet
- Search: several sources at once (`-s reddit,hn,x`), `--sort engagement|recent`, off-topic filtering
- Search backends: Tavily (free 1,000/month, no card) with a local quota guard; Brave metered against
  its monthly credit; official X API as an opt-in paid route
- `scour crawl --jsonl` streams pages as they arrive
- `scour auth` prompts with hidden input; adds `tavily`, `brave`, `searxng`, `x-api`
- Dockerfile and CI (Node 20, 22, 24 and a Docker build)

**Fixes**
- The CLI no longer hangs after an error once the headless browser has started
- Bot-check pages are detected and never returned as content
- Empty responses no longer crash extraction
- YouTube rate limiting is reported plainly with a 45-minute back-off
- The HTTP API refuses private, loopback and cloud-metadata addresses (SSRF guard)

## 0.1.0

First version: cost-tiered fetching with a $0 cap, unified `Document` schema, adapters for Reddit,
X, YouTube, GitHub, Hacker News, Stack Overflow, Wikipedia and RSS, search fan-out, crawl, map,
watch with alerts, CSS extraction, MCP server, Firecrawl-compatible API and `scour setup`.

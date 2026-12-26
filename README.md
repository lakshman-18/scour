# scour

**Read and search anything on the internet for $0.** Reddit threads, tweets and X Articles, YouTube
transcripts, GitHub, papers, PDFs, docs and any web page, as clean Markdown your AI can use.
A CLI, an MCP server for Claude/Cursor, and a Firecrawl-compatible API, all running on your machine.

[![ci](https://github.com/lakshman-18/scour/actions/workflows/ci.yml/badge.svg)](https://github.com/lakshman-18/scour/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![node](https://img.shields.io/badge/node-%E2%89%A522-339933)

## Install (2 minutes)

You need [Node.js 22 or newer](https://nodejs.org) and git. Then:

```bash
git clone https://github.com/lakshman-18/scour.git
cd scour
npm install          # installs dependencies and builds
npm link             # puts the `scour` command on your PATH
scour doctor         # shows what works on your machine and how to unlock the rest
```

That's it: reading pages, Reddit, X, GitHub, Hacker News, PDFs and Office files works now, with no keys and
no accounts. Optional, each a single command (`scour doctor` tells you which ones you're missing):

| For | Run |
|---|---|
| Reliable web search (free, 1,000/month, no card) | `scour auth tavily` |
| YouTube transcripts | `brew install yt-dlp` (or just have [pipx](https://pipx.pypa.io) or [uv](https://docs.astral.sh/uv/)) |
| Video key frames | `brew install ffmpeg` |
| JavaScript-heavy pages and screenshots | `npx playwright install chromium` |
| Claude Code / Claude app / Cursor | `scour setup` (or `--claude-desktop`, `--all`) |

Update later with `git pull && npm install`. Uninstall with `scour setup --remove`, `npm unlink -g scour-cli`,
and delete `~/.scour` (your cache, keys and settings).

## What you can do

```bash
scour get https://x.com/someone/status/123             # a tweet, or the full X Article behind it
scour get https://www.reddit.com/r/LocalLLaMA/comments/…  # the post and its threaded comments
scour get https://www.youtube.com/watch?v=zjkBMFhNj_g --frames 6   # transcript by chapter + 6 key frames of the slides
scour get https://arxiv.org/abs/1706.03762              # the whole paper, not just the abstract
scour get ./deck.pptx                                   # local files too: PDF, Word, PowerPoint, Excel, EPUB, CSV
scour search "from:OpenAI dots" -s x                    # one account's posts; "exact phrase", -word and names work everywhere
scour research "OpenAI Dots" -s reddit,hn,x             # search, read the best results, one cited pack
scour watch --search "my product" -s reddit,x --notify ntfy:my-topic --every 1h   # alerts on new mentions
scour insights "OpenAI Dots" "Grok Bot"                 # which topic is winning on X, and which posts get traction
scour ui                                                # the same, in a local web app
scour service install                                   # run watches + topics in the background, one daily digest
scour setup                                             # give Claude Code all of this, in one command
```

---

## Why scour

- **Free by default, and it stays free.** Every request starts at the cheapest route that works:
  cache, then the platform's own public endpoints, then a plain page fetch, then a headless browser.
  Paid services are refused unless you raise a spending cap, and free API allowances (Tavily, Brave)
  are counted locally so you're never billed by surprise.
- **Platforms, not just pages.** Generic scrapers return Reddit's or X's page shell. scour reads the
  platforms the way their own apps and embeds do: comment trees, likes, transcripts, full articles.
- **One shape for everything.** A tweet, a thread, a video and a PDF all come back as the same
  `Document` (text, author, date, engagement, media, links, provenance), so nothing downstream
  needs per-site code.
- **Drop-in for what you already use.** `scour serve` speaks Firecrawl's API (v1 and v2, verified
  with Firecrawl's own SDK), so n8n, LangChain, Dify or your own code can switch by changing a URL.
- **Warns when a page talks to your AI.** Every page is checked for text aimed at the AI reading it:
  "ignore your previous instructions", fake system tags, requests to send secrets somewhere, or orders
  to hide something from you. Instructions hidden with invisible Unicode or invisible HTML are removed
  and shown in the warning. Pages are never blocked by default, so an article *about* prompt injection
  stays readable (and is labelled as such). With the API, `checkPromptInjection: true` fails the request
  with Firecrawl's `SCRAPE_PROMPT_INJECTION_DETECTED`. Rules only, no model: free and instant.
  Turn it off with `SCOUR_INJECTION=off`.

## What it reads

| Source | Read | Search | Notes |
|---|---|---|---|
| Any web page | ✓ | via web search | Readability → Markdown; tables, code languages, absolute links kept; JS pages rendered |
| Sites with Markdown for Agents | ✓ | | asks for `text/markdown` first; Cloudflare sites answer 17–30× smaller |
| PDF, Word, PowerPoint, Excel, EPUB, CSV | ✓ | | converted locally, from the web or from your disk; slides keep tables, charts and speaker notes |
| Reddit | posts, threaded comments, subreddits | ✓ | Monid's free social API first when set up (scores and full comment threads), then scour's own routes |
| TikTok | videos (caption, transcript, comments), profiles with latest videos | ✓ (`--source tiktok`) | through Monid's free social API (needs Monid set up) |
| X / Twitter | tweets, media, quotes, **full X Articles**, the author's **whole thread**, accounts' posts | ✓ | no account; `from:handle` reads an account directly, search finds indexed tweets, your own archive is searchable offline, the official API gives live search (paid, opt-in) |
| YouTube | transcripts by chapter with timestamps, most-replayed moments, top comments, key frames | ✓ | any caption language; sponsor reads cut (SponsorBlock); no captions → local Whisper; via yt-dlp + ffmpeg |
| Instagram | reels, videos, posts and carousels: caption, counts, what is said, text on screen, key frames | | public posts with no account (via yt-dlp + ffmpeg + local Whisper + OCR); private or age-restricted posts need `scour login instagram`; paced to at most 20 posts an hour, 15–30 s apart, with a login |
| Any video (files or links) | screens, UI flow, on-screen text, narration, frames | | `scour video`: every click, field, scroll, dialog, error and wait in a screen recording; all local |
| Audio files | transcript | | transcribed on your machine with Whisper; nothing uploaded |
| GitHub | repos, READMEs, issues, PRs, files, profiles | ✓ | 60 req/h anonymous, 5,000 with a free token |
| Hacker News | stories and full comment trees | ✓ | |
| Bluesky | posts with reply threads, profiles | ✓ | public API, no account |
| arXiv | metadata, abstract and **full paper text** | ✓ | |
| npm / PyPI | metadata, downloads, README | npm | |
| Stack Overflow, Wikipedia, RSS/Atom/JSON Feed | ✓ | ✓ | feeds detected by content, not URL |
| Web search | | ✓ | Tavily (1,000 free/month) → SearXNG → DuckDuckGo → Marginalia |

`scour doctor` shows what works on your machine right now, and exactly how to fix anything that doesn't.

## Use it from

**The terminal.** Every command takes `--json`, `--stats` (route, time, cost) and `-o file`.

**Claude Code, Claude Desktop, Cursor (MCP).**

```bash
scour setup                 # Claude Code: MCP server + a skill that teaches Claude when to use it
scour setup --claude-desktop  # the Claude app's chat (then quit and reopen Claude)
scour setup --all           # Claude Code, Claude app, Cursor (backs up their configs first)
scour setup --remove        # undo
```

The claude.ai website can't start programs on your computer, so use the Claude desktop app's chat (or Claude Code).

Twelve tools: `scour_read` (with `images: N` to let the model see charts, screenshots and video frames),
`scour_read_many`, `scour_search`, `scour_research`, `scour_insights`, `scour_video`, `scour_youtube`, `scour_crawl`,
`scour_map`, `scour_screenshot`, `scour_watch`, `scour_extract`.

**Anything that speaks HTTP.**

```bash
scour serve                 # http://127.0.0.1:3002 — the same port as self-hosted Firecrawl
```

Firecrawl `/v1` and `/v2`: scrape (markdown, links, html, rawHtml, screenshot, `highlights`), crawl, batch scrape,
map and search. Point any Firecrawl client at `http://127.0.0.1:3002`. Native routes:
`/scour/get`, `/scour/search`, `/scour/watch`, `/scour/extract`, `/scour/doctor`.
Localhost only by default; other interfaces need an API key, and requests to private or cloud-metadata
addresses are refused.

```bash
docker build -t scour . && docker run -e SCOUR_API_KEY=change-me -p 127.0.0.1:3002:3002 -v scour-data:/data scour
```

**Your code.** In your project, `npm link scour-cli` (after the install above), then:

```ts
import { createScour } from 'scour-cli';
const s = await createScour();
const doc = await s.get('https://news.ycombinator.com/item?id=38792446');
doc.text; doc.author?.handle; doc.engagement?.comments; doc.provenance.costUsd; // 0
```

## Workflows

```bash
# Research: search → rank → read in full → one numbered, cited Markdown pack for any AI
scour research "best local LLM for coding" -s reddit,hn,youtube -n 8 -o pack.md

# Search several platforms at once, most-discussed first
scour search "rust async runtime" -s reddit,hn,x --sort engagement

# Precise search, the same operators everywhere
scour search "ToolMark" -s x                    # a word with inner capitals matches only that spelling
scour search "toolmark -forensic -firearm"      # lowercase matches any spelling; -word leaves results out
scour search '"no-code tool builder"' -s reddit  # exact phrase
scour search "from:OpenAI dots" -s x            # one account, read directly (no login)

# Watch a page, a feed, or a topic. Feeds and topics report only NEW items.
scour watch https://simonwillison.net/atom/everything/ --notify macos
scour watch --search "my startup" -s reddit,hn,x --notify slack:https://hooks.slack.com/… --every 30m

# Map a site in a second, crawl it, or stream pages as they arrive
scour map https://docs.example.com --search api
scour crawl https://docs.example.com -n 200 --include '/guides/' --jsonl > docs.jsonl

# Structured data, free. By example: show one value you can see, get every similar one (no selectors needed)
scour extract https://news.ycombinator.com -e "title=<a headline on the page>" --save hn --csv > hn.csv
scour extract https://news.ycombinator.com --rule hn       # saved rules repair themselves when the site's layout changes
scour extract https://news.ycombinator.com --list "tr.athing" -f "title=.titleline > a" -f "url=.titleline > a@href"
scour get https://shop.example.com/product --structured     # price, stock, rating, SKU…

# Understand a video: chapters, most replayed, transcript linked to each moment, top comments, and frames to look at
scour get https://youtu.be/zjkBMFhNj_g --frames 6            # frames saved to ./frames-<title>/ ; Claude gets them as images
scour get https://youtu.be/zjkBMFhNj_g --lang es              # Spanish captions, or YouTube's translation (falls back to the original)
scour get https://youtu.be/<no-captions> --transcribe         # local Whisper when a video has no captions
scour get ./meeting.m4a                                        # any audio/video file, transcribed on this Mac

# Only the parts of a long page that answer your question (BM25, no model, saves tokens)
scour get https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api --focus "secondary rate limits"

# Just the exact sentences, table rows and code that match, verbatim and quotable (Firecrawl's "highlights", free)
scour get https://en.wikipedia.org/wiki/Mount_Everest --highlights "height of Everest in metres"

# Do things on the page first: type, click, wait, scroll, screenshot (also Firecrawl's `actions`)
scour get https://example.com/search -a "write:#q=scour" -a "press:Enter" -a "wait:#results"

# Long crawls that survive interruptions: run the same command again to continue
scour crawl https://docs.example.com -n 2000 --state docs-crawl.json --jsonl >> docs.jsonl

# Images and visuals
scour get https://x.com/someone/status/123 --save-images ./images
scour screenshot https://example.com --full-page -o page.png
```

Every answer says what it hid and why ("Hid 14 results that spell 'ToolMark' differently"), so an empty result
is never a mystery.

### Understand any video: screen recordings, app walkthroughs, demos

```bash
scour video ~/Desktop/onboarding.mov       # or a Loom / Vimeo / X / YouTube link, or any .mp4
```

scour watches the whole recording, frame by frame, the way a person does. It doesn't just look at a few snapshots:

- **It keeps its eye on the pointer.** It learns what the cursor looks like from the moments it is clearly seen,
  then finds it by its shape in any frame. That works over any colour and while the screen is changing, and it
  also works for see-through cursors and touch dots.
- **Every step, with its result:** "clicked *Sign up* → showed error *Password must be at least 8 characters*",
  "typed *ana@example.com* into *Email address*", "scrolled down about 417 px", "tried to scroll, already at the
  end", "opened *Log out?*", "showed *Saved* briefly", "went to *Home* after loading (1.6 s)".
- **What each thing on screen is:** buttons, inputs, tabs, values, errors and titles, judged from the pixels
  around the text. Text the cursor covers is repaired from a moment when it was readable.
- **Typing, even hidden:** a typed value is read back. For password fields it reports that something was typed,
  by seeing the row of dots grow, and never shows the value.
- **How each step is known:** *seen* (the pointer was on it), *read* (the text changed) or *inferred*. Nothing
  is invented.
- **Report:** a summary, the steps table with timings, a Mermaid flow, each screen's contents, the waits, steps
  to do it again, and pictures with the clicked element boxed. `--json` gives all of it structured.
- **Narration:** what was said during each step, transcribed on your machine.

All of it runs locally: ffmpeg, Apple Vision OCR on macOS (Tesseract elsewhere, if installed), Whisper. Then ask
your AI for the onboarding steps, a test plan, a bug report or an automation script, grounded in what really
happened on screen.

Accuracy is checked against a recording where the true clicks are known: `npm run bench:video` records a fake app
with Playwright, logs every real click, and scores the watcher against it (16 of 16 steps, no extras).

### YouTube creator tools

scour measures and scores; your AI writes the scripts, titles and replies from the result.

```bash
scour yt outliers "claude code tutorial"        # niche videos ranked by views over their OWN channel's median
scour yt keywords claude code --deep             # what people actually type into YouTube search
scour yt audit https://www.youtube.com/@name     # hits, misses, and the title/length patterns behind them
scour yt hook "I spent $2,000 testing 7 AI tools" "Hey guys welcome back"   # five-property hook score
scour yt title "My title" -t "THUMB TEXT"        # truncation, vagueness, a thumbnail that repeats the title
scour yt chapters <video>                        # chapters from where the topic shifts, valid for YouTube
scour yt chapters <video> --check chapters.txt   # will YouTube show yours?
scour yt shorts <video>                          # the Shorts inside a long video, ranked by what viewers replay
scour yt edit ./raw-recording.mp4                # dead air, filler words and retakes, with timecodes
scour yt comments <video>                        # questions, requests, criticism, praise, spam; what to pin
scour yt retention retention.csv -v <video>      # Studio export: hook leak, cliffs and what was said there
```

In Claude these are one tool, `scour_youtube`.

### Your own X posts

Search engines index few posts from smaller accounts, so a plain topic search won't find most of yours.

```bash
scour me x https://x.com/you/status/123     # your handle, or a link to any of your posts (fastest to set up)
scour import x-archive ~/Downloads/twitter-2026-….zip   # everything you've ever posted, searchable offline
```

After `scour me x`, every X search also checks the posts X shows publicly on your profile (no login). The archive
is the one X lets every account download (Settings → Your account → Download an archive of your data); scour keeps
only the posts and their counts. The web app's Status page has the same setting.

### Trend and pattern insights (X first; Reddit, HN and Bluesky too)

```bash
scour track "OpenAI Dots" "Grok Bot" -s x        # start tracking: collects posts and their likes/replies
scour insights "OpenAI Dots"                       # what works: formats, opening styles, length, timing, top + rising posts
scour insights "OpenAI Dots" "Grok Bot" "Meta Muse" # which topic is winning (last 7 days, by momentum)
```

Each run records posts' traits and current likes and replies, and re-checks recent posts for free, so momentum
(likes gained per hour) appears from the second run on. Findings are only reported when an effect is strong and
backed by enough posts, and the report states its limits: free X data has likes and replies but no views, reposts
or follower counts (the official X API adds views when you allow spend), and search indexes favour popular posts.

### Background service and daily digest

```bash
scour service install --every 30 --digest 08:00 --notify ntfy:my-topic   # macOS LaunchAgent
scour service status | logs | digest | uninstall
```

Watches run every N minutes; tracked topics refresh every 3 hours by default (they use search quota); at the digest
time you get one summary: which topic is winning, new and rising posts per topic, and new items on every watch.
Digests are also saved to `~/.scour/digests/`. On Linux, `install` prints the equivalent crontab line.

### Local web app

```bash
scour ui            # opens http://127.0.0.1:3003
```

Read (with copy/download), search across platforms, research packs, watches (add, check, remove, digest preview),
insights with charts and topic comparison, and a status page. It runs only on your machine; scraped content is
sanitised and the page forbids inline scripts, and the server refuses cross-site and DNS-rebinding requests.

Alerts go to `ntfy:<topic>` (phone push, free, no account), `slack:<webhook>`, `discord:<webhook>`,
`telegram:<chat_id>@<bot_token>`, `webhook:<url>` (n8n, Zapier, Make) or `macos`. Topic watches only
alert on results that are actually about the topic and newer than the watch.

## What it costs

| | Firecrawl (Sept 2026) | scour |
|---|---|---|
| Page → Markdown | 1 credit (Hobby: $19 for 5,000) | $0 |
| Search | 2 credits per 10 results | $0 (keyless engines, or Tavily's free 1,000/month) |
| JSON extraction | +4 credits per page (LLM) | $0 (selectors or schema.org; your agent does the rest) |
| Change monitoring | 7 credits per page per check | $0 |

The optional paid routes (Firecrawl, Jina with a key, Exa, the official X API) only run when you pass
`--max-cost`, and the ledger is charged *before* each call. `scour doctor` shows this month's usage of
free allowances.

## Optional extras

```bash
npx playwright install chromium   # JS-only pages and screenshots (scour asks for this when needed)
brew install yt-dlp               # YouTube transcripts (or just have pipx/uv installed)
brew install ffmpeg               # key frames from videos
pipx install mlx-whisper          # faster local transcription (Apple Silicon); otherwise scour runs it through pipx
                                  # (Whisper large-v3-turbo on Apple Silicon, "small" elsewhere; SCOUR_WHISPER_MODEL overrides)
scour auth tavily                 # reliable web + X topic search, free 1,000/month, no card
scour auth github --token "$(gh auth token)"
```

`scour auth <service>` prompts with hidden input and stores keys in `~/.scour` with mode 0600.
They are sent only to the service they belong to.

### Monid: the last resort (optional)

[Monid](https://monid.ai) puts hundreds of data tools behind one key and a prepaid wallet. Set it up with
`npm i -g @monid-ai/cli`, then `monid keys add -k <your key> -l main`. scour then uses it like this:

- **Automatically, for free:** when every free scour route fails on a page, scour tries Monid's free fetcher
  (1,000 pages a day). Web search tries Monid's free search before the keyless engines.
- **Paid, only if you allow it:** a rendering scraper with proxies ($0.002 a page) runs only with
  `--max-tier paid --max-cost <usd>`. Its cost is charged to scour's budget and shown in the receipt.
- **Anything else:** `scour monid find "<need>"`, `scour monid show <provider> <endpoint>` and
  `scour monid run <provider> <endpoint> --query '{…}'`, or the `scour_monid` MCP tool. Free endpoints always
  run. A paid one runs only when its price fits `--max-cost` (MCP: `max_cost_usd`); otherwise it is refused
  before anything is spent.
- **Free social API (Reddit, TikTok, YouTube):** Reddit is read through Monid first. Compared side by side, it
  returned scores and full comment threads where scour's own route got none. TikTok is read only through Monid.
  YouTube stays on scour's own route, which is faster and adds chapters and replay peaks; Monid's transcript and
  comments are the backup when YouTube blocks scour. Monid allows 50 free calls an hour and 200 a day. scour
  counts its calls, stops just short of the limits, and falls back to its own routes until the quota resets.
  `scour monid status` shows what is left.
- **Off switch:** `SCOUR_MONID=off`. Page addresses on your own machine or network are never sent to Monid.

## Principles and limits

- **No CAPTCHA solving, no forged tokens, no anti-bot evasion.** When a site puts up a human check,
  scour says so and stops; it never returns the check page as if it were content. Some sites
  (IMDb, for example) are therefore unreadable, and that's deliberate.
- `crawl` respects robots.txt and paces each host; a 429 or 503 slows every later request to that site (Retry-After
  honoured) until it answers normally again. Single reads are treated as user-directed.
- **Logins are optional and yours.** `scour login <site>` opens a real browser where you sign in yourself; scour
  never sees the password and the session stays in `~/.scour/sessions`. Sites can link accounts by IP and browser
  fingerprint, so automating any account on your machine can affect your other accounts there. For X, replies are
  left to the paid API or a login you choose to risk; by default scour reads the author's thread from Thread Reader
  App and says how many replies it could not show.
- **Keyless web search is fragile.** Engines rate-limit heavy use; scour backs off automatically and
  Tavily's free tier fixes it properly.
- **YouTube** token-gates caption files; transcripts need yt-dlp, and heavy use gets a connection
  throttled for a while (scour detects this and backs off).
- **X topic search without the paid API** finds popular, indexed tweets, not a real-time feed. Reading an account
  directly shows the 20–100 posts X shows logged out (usually the newest). X rate-limits the by-name route heavily,
  so scour learns each account's id once (from any of its posts) and uses the by-id route after that.
- Platforms change. `npm run smoke` is a live check of every route; run it on a schedule.

## Development

```bash
npm install && npm run build
npm test           # 99 offline tests, no network needed
npm run smoke      # live check of every route against real sites
npm run compat     # drives `scour serve` with Firecrawl's official SDK
```

Adding a platform takes about 50 lines; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Troubleshooting

| Problem | Fix |
|---|---|
| `scour: command not found` | run `npm link` inside the cloned folder, or call `node bin/scour.js` |
| Web search returns nothing / "CAPTCHA cool-down" | keyless engines rate-limit; `scour auth tavily` (free) fixes it |
| "needs the headless tier" / screenshots fail | `npx playwright install chromium` |
| YouTube "rate-limiting this connection" | YouTube throttles heavy use per IP; scour pauses for 45 minutes and resumes |
| Claude doesn't see scour | `scour setup` (Claude Code) or `scour setup --claude-desktop`, then fully quit and reopen the app |
| Anything else | `scour doctor`, then [open an issue](https://github.com/lakshman-18/scour/issues) with its output |

## Responsible use

scour reads what is publicly available, at a human pace, the way a browser would. It does not solve CAPTCHAs,
forge tokens or evade bot protection, and crawls respect robots.txt. You are responsible for how you use it:
follow each site's terms, respect copyright and privacy, and don't use it to collect personal data or to
overload anyone's servers. Logged-in reading (`scour login`) is opt-in and uses your own session at your own risk.

## Contributing

Bug reports, fixes and new platform adapters are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[code of conduct](CODE_OF_CONDUCT.md). Security issues: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

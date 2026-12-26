import { STOPWORDS } from './query.js';

/**
 * Query-focused Markdown (Crawl4AI calls it "fit markdown"): keep only the
 * parts of a page that are about the question, so an AI reads 5 relevant
 * paragraphs instead of 50. Blocks (paragraphs, lists, tables, code) are
 * ranked with BM25 against the question; the best ones are kept in their
 * original order, each under its section heading, with "…" where text was
 * left out. Deterministic and free: no model involved.
 */
export interface FocusResult {
  text: string;
  /** Blocks kept, of all blocks. 0 kept means nothing matched and `text` is the original. */
  kept: number;
  total: number;
}

interface Block {
  kind: 'heading' | 'body';
  level: number;
  text: string;
  /** Index of the heading this block sits under. */
  section: number;
}

export function focusMarkdown(md: string, question: string, opts: { budgetChars?: number } = {}): FocusResult {
  const blocks = splitBlocks(md);
  const body = blocks.map((b, i) => ({ b, i })).filter((x) => x.b.kind === 'body');
  const q = [...new Set(tokens(question))];
  if (!q.length || body.length < 3) return { text: md, kept: 0, total: body.length };

  // BM25 over blocks; each block also "contains" its section heading, which
  // is usually what tells you a paragraph is the relevant one.
  const docs = body.map(({ b }) => tokens(`${b.text} ${b.section >= 0 ? blocks[b.section]!.text : ''}`));
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const k1 = 1.2;
  const b = 0.75;
  const scores = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    return q.reduce((s, t) => {
      const f = tf.get(t) ?? 0;
      if (!f) return s;
      const idf = Math.log(1 + (docs.length - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
      return s + (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg));
    }, 0);
  });
  const top = Math.max(...scores);
  if (top <= 0) return { text: md, kept: 0, total: body.length };

  const totalChars = body.reduce((n, x) => n + x.b.text.length, 0);
  const budget = opts.budgetChars ?? Math.max(1500, Math.round(totalChars * 0.35));
  const ranked = scores
    .map((s, j) => ({ s, j }))
    .filter((x) => x.s >= top * 0.25)
    .sort((x, y) => y.s - x.s);
  const keep = new Set<number>();
  let used = 0;
  for (const { j } of ranked) {
    const len = body[j]!.b.text.length;
    if (keep.size >= 3 && used + len > budget) continue;
    keep.add(body[j]!.i);
    used += len;
  }

  // Original order, each kept block under its heading, gaps marked.
  const out: string[] = [];
  const headed = new Set<number>();
  let last = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (!keep.has(i)) continue;
    const sec = blocks[i]!.section;
    if (sec >= 0 && !headed.has(sec)) {
      if (last >= 0 && sec > last + 1) out.push('…');
      out.push(blocks[sec]!.text);
      headed.add(sec);
      last = sec;
    }
    if (last >= 0 && i > last + 1 && out.at(-1) !== '…') out.push('…');
    out.push(blocks[i]!.text);
    last = i;
  }
  if (last < blocks.length - 1) out.push('…');
  return { text: out.join('\n\n'), kept: keep.size, total: body.length };
}

/** Paragraphs, list runs, tables and code fences stay whole; headings are their own blocks. */
function splitBlocks(md: string): Block[] {
  const blocks: Block[] = [];
  let section = -1;
  let buf: string[] = [];
  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) blocks.push({ kind: 'body', level: 0, text, section });
    buf = [];
  };
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      flush();
      const fence = [line];
      for (i++; i < lines.length; i++) {
        fence.push(lines[i]!);
        if (/^```/.test(lines[i]!)) break;
      }
      buf = fence;
      flush();
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: 'heading', level: h[1]!.length, text: line.trim(), section: -1 });
      section = blocks.length - 1;
      continue;
    }
    if (!line.trim()) {
      // Lists and tables continue across single blank lines only if the next line continues them.
      const next = lines[i + 1] ?? '';
      const listy = /^\s*([-*+]|\d+\.)\s/.test(buf.at(-1) ?? '') && /^\s*([-*+]|\d+\.)\s/.test(next);
      if (!listy) flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

function tokens(s: string): string[] {
  return (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 && !STOPWORDS.has(t)).map(stem);
}

/** Light stemming so "agents" matches "agent" and "pricing" matches "price". */
function stem(t: string): string {
  if (t.length <= 4) return t;
  return t.replace(/(ies)$/, 'y').replace(/(ing|ed|es|s)$/, '').replace(/e$/, '');
}

/**
 * Highlights: the exact sentences, table rows and code blocks on a page that
 * answer a query, verbatim (Firecrawl's `highlights` format, done with BM25
 * instead of a paid LLM call). Sentences from the same paragraph re-join,
 * table rows come back under their header row, code stays fenced. Nothing is
 * rewritten, so every line can be quoted. Returns '' when nothing matches.
 */
export function highlightMarkdown(md: string, query: string, opts: { maxChars?: number } = {}): string {
  const maxChars = Math.min(Math.max(opts.maxChars ?? 3000, 100), 20000);
  const blocks = splitBlocks(md);
  interface Unit { block: number; order: number; text: string; header?: string; kind: 'sentence' | 'row' | 'code' | 'item' }
  const units: Unit[] = [];
  blocks.forEach((b, bi) => {
    if (b.kind !== 'body') return;
    const lines = b.text.split('\n');
    if (/^```/.test(b.text)) units.push({ block: bi, order: 0, text: b.text, kind: 'code' });
    else if (lines.length >= 2 && lines.every((l) => /^\s*\|/.test(l))) {
      const header = lines.slice(0, 2).join('\n');
      lines.slice(2).forEach((l, i) => units.push({ block: bi, order: i, text: l, header, kind: 'row' }));
    } else if (lines.every((l) => /^\s*([-*+]|\d+\.)\s/.test(l) || /^\s{2,}\S/.test(l))) {
      lines.forEach((l, i) => units.push({ block: bi, order: i, text: l, kind: 'item' }));
    } else {
      // A sentence ends at . ! ? followed by a space and a capital, digit or opening quote: URLs and "[!NOTE]" stay whole.
      const sentences = b.text.replace(/\n/g, ' ').split(/(?<=[.!?]["'”’)\]]*)\s+(?=[\p{Lu}\p{N}"'“‘(\[*_`])|(?<=[。！？])/u);
      sentences.forEach((s, i) => s.trim() && units.push({ block: bi, order: i, text: s.trim(), kind: 'sentence' }));
    }
  });
  const q = [...new Set(tokens(query))];
  if (!q.length || !units.length) return '';

  const docs = units.map((u) => tokens(`${u.text} ${blocks[blocks[u.block]!.section]?.text ?? ''}`));
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const scores = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    let hit = 0;
    for (const t of q) {
      const f = tf.get(t) ?? 0;
      if (!f) continue;
      hit++;
      const idf = Math.log(1 + (docs.length - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
      s += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.length) / avg));
    }
    // Units matching more of the query's terms beat ones repeating a single term.
    return s * (hit / q.length);
  });
  const top = Math.max(...scores);
  if (top <= 0) return '';

  const keep = new Set<number>();
  let used = 0;
  for (const j of scores.map((_, j) => j).filter((j) => scores[j]! >= top * 0.3).sort((a, b) => scores[b]! - scores[a]!)) {
    const len = units[j]!.text.length;
    if (keep.size && used + len > maxChars) continue;
    keep.add(j);
    used += len;
  }

  // Original order; neighbours from one block re-join.
  const groups: { block: number; units: Unit[] }[] = [];
  for (let j = 0; j < units.length; j++) {
    if (!keep.has(j)) continue;
    const u = units[j]!;
    const g = groups.at(-1);
    if (g && g.block === u.block) g.units.push(u);
    else groups.push({ block: u.block, units: [u] });
  }
  const out = groups.map(({ units: us }) => {
    const u0 = us[0]!;
    if (u0.kind === 'row') return `${u0.header}\n${us.map((u) => u.text).join('\n')}`;
    if (u0.kind === 'item') return us.map((u) => u.text).join('\n');
    if (u0.kind === 'code') return us.map((u) => u.text).join('\n\n');
    // Sentences that were not next to each other on the page get a visible gap.
    return us.map((u, i) => (i && u.order !== us[i - 1]!.order + 1 ? `… ${u.text}` : u.text)).join(' ');
  });
  let text = out.join('\n\n');
  if (text.length > maxChars) {
    const cut = text.slice(0, maxChars);
    const end = Math.max(cut.lastIndexOf('\n\n'), cut.lastIndexOf('. '), cut.lastIndexOf(' '));
    text = `${cut.slice(0, end > maxChars * 0.5 ? end + 1 : maxChars).trimEnd()}…`;
  }
  return text;
}

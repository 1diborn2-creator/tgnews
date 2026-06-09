import type { FeedItem, SourceConfig } from './types.ts';
import { cleanText, decodeHtmlEntities, normalizeWhitespace, safeUrl, sha256, stripHtml } from './utils.ts';

export type SourceCollectionResult = {
  sourceId: string;
  sourceName: string;
  status: 'ok' | 'error';
  itemCount: number;
  errorMessage: string | null;
};

export type FeedCollectionResult = {
  items: FeedItem[];
  sources: SourceCollectionResult[];
};

function extractTag(block: string, tagName: string): string | null {
  const tag = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(block);
  return tag ? tag[1] : null;
}

function extractLinkFromBlock(block: string): string | null {
  const withHref = /<link\b[^>]*href="([^"]+)"[^>]*\/?>/i.exec(block);
  if (withHref) return withHref[1];

  const linkTag = extractTag(block, 'link');
  if (linkTag) return cleanText(linkTag);

  return null;
}

function parseDate(value: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function matchesKeywords(text: string, keywords?: string[]): boolean {
  if (!keywords || keywords.length === 0) return true;

  const normalized = text.toLowerCase();
  return keywords.some((keyword) => normalized.includes(keyword.toLowerCase()));
}

function normalizeFingerprintText(value: string): string {
  return cleanText(value)
    .toLowerCase()
    .replace(/['’"`]/g, '')
    .replace(/[^a-z0-9а-яё]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildFingerprint(title: string, summary: string, link: string): string {
  const titleKey = normalizeFingerprintText(title);
  const summaryKey = normalizeFingerprintText(summary).slice(0, 160);
  const urlKey = (() => {
    try {
      const parsed = new URL(link);
      return `${parsed.hostname}${parsed.pathname}`.toLowerCase();
    } catch {
      return link.toLowerCase();
    }
  })();

  return sha256([titleKey, summaryKey, urlKey].filter(Boolean).join('|'));
}

function shouldKeepHtmlItem(url: string, title: string, source: SourceConfig): boolean {
  const sourceUrl = new URL(source.url);
  const parsedUrl = new URL(url);

  if (parsedUrl.hostname !== sourceUrl.hostname) {
    return false;
  }

  const sourcePath = sourceUrl.pathname.replace(/\/+$/, '');
  const itemPath = parsedUrl.pathname;
  if (itemPath === sourcePath) {
    return false;
  }

  if (title.length < 18 || title.length > 240) {
    return false;
  }

  const blockedLabels = new Set([
    'home',
    'news',
    'blog',
    'press',
    'rss',
    'subscribe',
    'privacy policy',
    'terms',
    'careers',
    'help',
    'contact',
    'login',
    'sign in',
    'sign up',
    'more',
    'load more',
  ]);

  if (blockedLabels.has(title.toLowerCase())) {
    return false;
  }

  if (source.format === 'html') {
    if (sourcePath && !itemPath.startsWith(`${sourcePath}/`) && !itemPath.startsWith(`${sourcePath}-`) && !itemPath.startsWith(`${sourcePath}?`)) {
      return false;
    }
  }

  return true;
}

function parseFeedBlocks(xml: string): string[] {
  const itemBlocks = xml.match(/<item\b[\s\S]*?<\/item>/gi);
  if (itemBlocks && itemBlocks.length > 0) {
    return itemBlocks;
  }

  const entryBlocks = xml.match(/<entry\b[\s\S]*?<\/entry>/gi);
  if (entryBlocks && entryBlocks.length > 0) {
    return entryBlocks;
  }

  return [];
}

function extractHtmlArticleBlocks(html: string): string[] {
  const articleBlocks = html.match(/<article\b[\s\S]*?<\/article>/gi);
  if (articleBlocks && articleBlocks.length > 0) {
    return articleBlocks;
  }

  const mainBlocks = html.match(/<main\b[\s\S]*?<\/main>/i);
  if (mainBlocks && mainBlocks.length > 0) {
    return mainBlocks;
  }

  return [html];
}

function extractFirstHref(block: string): string | null {
  const hrefMatch = /<a\b[^>]*href="([^"]+)"[^>]*>/i.exec(block);
  return hrefMatch ? hrefMatch[1] : null;
}

function extractFirstTagText(block: string, tagNames: string[]): string | null {
  for (const tagName of tagNames) {
    const match = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(block);
    if (match) {
      const text = cleanText(match[1]);
      if (text) return text;
    }
  }

  return null;
}

function parseHtmlBlocks(html: string, source: SourceConfig): FeedItem[] {
  const baseUrl = new URL(source.url);
  const blocks = extractHtmlArticleBlocks(html);
  const items: FeedItem[] = [];
  const seen = new Set<string>();

  for (const block of blocks) {
    const anchorCandidates = block.match(/<a\b[^>]*href="[^"]+"[^>]*>[\s\S]*?<\/a>/gi) ?? [];
    const candidates = block === html || anchorCandidates.length > 1 ? anchorCandidates : [block];

    for (const candidate of candidates) {
      const href = extractFirstHref(candidate);
      if (!href) continue;

      let resolvedUrl: URL;
      try {
        resolvedUrl = new URL(href, baseUrl);
      } catch {
        continue;
      }

      const title =
        extractFirstTagText(candidate, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) ||
        cleanText(candidate.replace(/<a\b[^>]*>/i, '').replace(/<\/a>/i, ''));
      if (!title) continue;

      const url = safeUrl(resolvedUrl.toString());
      if (!url || !shouldKeepHtmlItem(url, title, source)) continue;

      const summary = extractFirstTagText(candidate, ['p', 'summary', 'figcaption']) || '';
      const content = cleanText(candidate);
      const combinedText = `${title} ${summary} ${content}`;
      if (!matchesKeywords(combinedText, source.keywords)) continue;

      const digestKey = buildFingerprint(title, summary || content, url);
      if (seen.has(digestKey)) continue;
      seen.add(digestKey);

      items.push({
        id: digestKey,
        sourceId: source.id,
        sourceName: source.name,
        sourceUrl: source.url,
        sourceType: source.type,
        sourcePriority: source.priority ?? null,
        company: source.company,
        title,
        url,
        publishedAt: null,
        summary,
        content,
        categories: [],
        rawDateText: null,
        score: 0,
        digestKey,
        companies: [],
        themes: [],
        aiSummary: null,
        aiSummarySource: null,
      });
    }
  }

  return items;
}

function parseSourceFeed(xml: string, source: SourceConfig): FeedItem[] {
  const blocks = parseFeedBlocks(xml);
  const items: FeedItem[] = [];

  for (const block of blocks) {
    const title = cleanText(extractTag(block, 'title'));
    if (!title) continue;

    const description = cleanText(extractTag(block, 'description') ?? extractTag(block, 'summary') ?? extractTag(block, 'content:encoded'));
    const content = cleanText(extractTag(block, 'content') ?? extractTag(block, 'summary') ?? extractTag(block, 'description'));
    const link = safeUrl(extractLinkFromBlock(block) ?? '');
    if (!link) continue;

    const dateText = cleanText(
      extractTag(block, 'pubDate') ??
        extractTag(block, 'published') ??
        extractTag(block, 'updated') ??
        extractTag(block, 'dc:date'),
    );

    const categories = Array.from(
      new Set(
        (block.match(/<category\b[^>]*>([\s\S]*?)<\/category>/gi) ?? [])
          .map((category) => cleanText(category.replace(/<\/?category\b[^>]*>/gi, '')))
          .filter(Boolean),
      ),
    );

    const publishedAt = parseDate(dateText || null);
    const digestKey = buildFingerprint(title, description || content, link);
    const combinedText = `${title} ${description} ${content}`;
    if (!matchesKeywords(combinedText, source.keywords)) {
      continue;
    }

    items.push({
      id: digestKey,
      sourceId: source.id,
      sourceName: source.name,
      sourceUrl: source.url,
      sourceType: source.type,
      sourcePriority: source.priority ?? null,
      company: source.company,
      title,
      url: link,
      publishedAt,
      summary: description,
      content,
      categories,
      rawDateText: dateText || null,
      score: 0,
      digestKey,
      companies: [],
      themes: [],
      aiSummary: null,
      aiSummarySource: null,
    });
  }

  return items;
}

async function fetchFeedContent(url: string): Promise<{ text: string; contentType: string | null }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  const response = await fetch(url, {
    signal: controller.signal,
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; AI-News-Digest/0.1)',
      accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
    },
  }).finally(() => clearTimeout(timeout));

  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }

  return {
    text: await response.text(),
    contentType: response.headers.get('content-type'),
  };
}

function isXmlLike(text: string, contentType: string | null, source: SourceConfig): boolean {
  if (source.format === 'html') return false;

  if (source.format === 'rss') return true;

  const normalizedContentType = contentType?.toLowerCase() ?? '';
  if (normalizedContentType.includes('xml') || normalizedContentType.includes('rss') || normalizedContentType.includes('atom')) {
    return true;
  }

  const leading = text.trimStart().slice(0, 120).toLowerCase();
  return leading.startsWith('<?xml') || leading.startsWith('<rss') || leading.startsWith('<feed');
}

export async function collectFeedItems(sources: SourceConfig[]): Promise<FeedCollectionResult> {
  const settled = await Promise.allSettled(
    sources.map(async (source) => {
      const { text, contentType } = await fetchFeedContent(source.url);
      if (isXmlLike(text, contentType, source)) {
        return parseSourceFeed(text, source);
      }

      return parseHtmlBlocks(text, source);
    }),
  );

  const items: FeedItem[] = [];
  const sourceResults: SourceCollectionResult[] = [];

  for (let index = 0; index < settled.length; index += 1) {
    const result = settled[index];
    const source = sources[index];
    if (!source) continue;

    if (result.status === 'fulfilled') {
      items.push(...result.value);
      sourceResults.push({
        sourceId: source.id,
        sourceName: source.name,
        status: 'ok',
        itemCount: result.value.length,
        errorMessage: null,
      });
      continue;
    }

    const errorMessage = result.reason instanceof Error ? result.reason.message : String(result.reason);
    sourceResults.push({
      sourceId: source.id,
      sourceName: source.name,
      status: 'error',
      itemCount: 0,
      errorMessage,
    });
  }

  return { items, sources: sourceResults };
}

export function parseFeedXmlForTesting(xml: string, source: SourceConfig): FeedItem[] {
  return parseSourceFeed(xml, source);
}

export function parseHtmlForTesting(html: string, source: SourceConfig): FeedItem[] {
  return parseHtmlBlocks(html, source);
}

export function parseSourceTextForTesting(text: string, source: SourceConfig, contentType: string | null = null): FeedItem[] {
  if (isXmlLike(text, contentType, source)) {
    return parseSourceFeed(text, source);
  }

  return parseHtmlBlocks(text, source);
}

export function normalizeFeedText(value: string): string {
  return normalizeWhitespace(decodeHtmlEntities(stripHtml(value)));
}

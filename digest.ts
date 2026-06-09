import { createHash } from 'node:crypto';
import type { DigestGroup, DigestResult, FeedItem, SourceConfig } from './types.ts';
import { cleanText, escapeHtml, truncate } from './utils.ts';
import { summarizeDigest } from './summary.ts';

const TELEGRAM_MESSAGE_LIMIT = 3900;
const COMPANY_ORDER = ['OpenAI', 'Meta', 'Microsoft', 'Anthropic', 'Perplexity', 'Google', 'NVIDIA', 'Apple', 'Other'];

const COMPANY_KEYWORDS: Record<string, string[]> = {
  OpenAI: ['openai', 'chatgpt', 'gpt', 'sora'],
  Meta: ['meta', 'facebook', 'instagram', 'whatsapp', 'threads', 'messenger', 'quest', 'llama', 'meta ai'],
  Microsoft: ['microsoft', 'copilot', 'azure', 'm365', 'windows', 'bing', 'github', 'linkedin', 'foundry'],
  Anthropic: ['anthropic', 'claude'],
  Perplexity: ['perplexity', 'comet', 'sonar', 'pplx', 'computer'],
  Google: ['google', 'gemini', 'deepmind', 'vertex'],
  NVIDIA: ['nvidia', 'cuda', 'blackwell', 'dgx'],
  Apple: ['apple', 'ios', 'mac', 'ipad', 'siri', 'apple intelligence'],
};

const THEME_DEFINITIONS: Array<{ theme: string; keywords: string[] }> = [
  { theme: 'Product', keywords: ['launch', 'launches', 'release', 'released', 'announce', 'announces', 'ship', 'shipping', 'update', 'feature', 'features', 'product'] },
  { theme: 'Research', keywords: ['research', 'paper', 'study', 'benchmark', 'benchmarks', 'eval', 'evaluation', 'model', 'models', 'training', 'pretraining'] },
  { theme: 'Business', keywords: ['funding', 'acquisition', 'acquires', 'acquired', 'partnership', 'partners', 'revenue', 'earnings', 'sales', 'growth', 'enterprise', 'customer'] },
  { theme: 'Policy', keywords: ['policy', 'safety', 'regulation', 'regulatory', 'law', 'lawsuit', 'copyright', 'compliance', 'governance'] },
  { theme: 'Infrastructure', keywords: ['api', 'platform', 'infrastructure', 'cloud', 'inference', 'compute', 'datacenter', 'data center', 'server', 'chip', 'processor'] },
  { theme: 'Security', keywords: ['security', 'vulnerability', 'breach', 'hack', 'risk', 'malware', 'privacy', 'abuse'] },
  { theme: 'Consumer', keywords: ['mobile', 'app', 'consumer', 'users', 'chat', 'assistant', 'browser', 'device'] },
];

const IMPORTANCE_KEYWORDS = [
  'launch',
  'launches',
  'release',
  'released',
  'model',
  'models',
  'agent',
  'agents',
  'partnership',
  'partnerships',
  'funding',
  'acquires',
  'acquisition',
  'security',
  'safety',
  'policy',
  'enterprise',
  'api',
  'benchmark',
  'research',
  'chip',
  'processor',
  'inference',
];

function detectCompanies(item: FeedItem): string[] {
  const text = `${item.title} ${item.summary} ${item.content}`.toLowerCase();
  const matches = COMPANY_ORDER.filter((company) => {
    if (company === 'Other') return false;
    return COMPANY_KEYWORDS[company].some((keyword) => text.includes(keyword));
  });

  if (matches.length > 0) {
    return matches;
  }

  return item.company ? [item.company] : ['Other'];
}

function detectThemes(item: FeedItem): string[] {
  const text = `${item.title} ${item.summary} ${item.content}`.toLowerCase();
  const categories = item.categories.map((category) => cleanText(category).toLowerCase());
  const matches = THEME_DEFINITIONS.filter(({ keywords }) =>
    keywords.some((keyword) => text.includes(keyword) || categories.some((category) => category.includes(keyword))),
  ).map(({ theme }) => theme);

  if (matches.length > 0) {
    return matches;
  }

  if (item.sourceType === 'official') {
    return ['Product'];
  }

  return ['General'];
}

function sourceTypeWeight(sourceType: FeedItem['sourceType']): number {
  switch (sourceType) {
    case 'official':
      return 3000;
    case 'media':
      return 2000;
    default:
      return 1000;
  }
}

function importanceScore(item: FeedItem): number {
  const sourcePriority = Number.isFinite(item.sourcePriority ?? NaN) ? (item.sourcePriority as number) : 0;
  const sourceBase = sourceTypeWeight(item.sourceType);
  const title = item.title.toLowerCase();
  const text = `${item.title} ${item.summary} ${item.content}`.toLowerCase();
  let score = sourceBase + sourcePriority * 5;

  for (const keyword of IMPORTANCE_KEYWORDS) {
    if (text.includes(keyword)) {
      score += 30;
    }
  }

  if (
    title.includes('openai') ||
    title.includes('anthropic') ||
    title.includes('google') ||
    title.includes('microsoft') ||
    title.includes('meta') ||
    title.includes('perplexity') ||
    title.includes('nvidia')
  ) {
    score += 50;
  }

  if (/announce|announces|announced|launch|launches|released|release/i.test(item.title)) {
    score += 35;
  }

  if (item.categories.length > 0) {
    score += Math.min(item.categories.length * 8, 32);
  }

  if (item.publishedAt) {
    score += 20;
  }

  return score;
}

function withinLast24Hours(item: FeedItem, now = new Date()): boolean {
  if (!item.publishedAt) return true;
  const publishedAt = new Date(item.publishedAt);
  if (Number.isNaN(publishedAt.getTime())) return true;
  const diffMs = now.getTime() - publishedAt.getTime();
  return diffMs >= 0 && diffMs <= 24 * 60 * 60 * 1000;
}

function uniqueByDigest(items: FeedItem[]): FeedItem[] {
  const seen = new Set<string>();
  const seenUrls = new Set<string>();
  const deduped: FeedItem[] = [];

  for (const item of items) {
    const key = item.digestKey || createHash('sha256').update(`${item.sourceId}|${item.title}|${item.url}`).digest('hex');
    const urlKey = (() => {
      try {
        const parsed = new URL(item.url);
        return `${parsed.hostname}${parsed.pathname}`.toLowerCase();
      } catch {
        return item.url.toLowerCase();
      }
    })();

    if (seen.has(key) || seenUrls.has(urlKey)) continue;
    seen.add(key);
    seenUrls.add(urlKey);
    deduped.push(item);
  }

  return deduped;
}

export type PrepareItemsStats = {
  inputItems: number;
  withinWindowItems: number;
  dedupedItems: number;
  outputItems: number;
  filteredByAge: number;
  filteredByDigest: number;
  truncatedByLimit: number;
};

export type PrepareItemsResult = {
  items: FeedItem[];
  stats: PrepareItemsStats;
};

export function prepareItemsWithStats(items: FeedItem[], maxItems: number, now = new Date()): PrepareItemsResult {
  const inputItems = items.length;
  const withinWindowItems = items.filter((item) => withinLast24Hours(item, now));
  const dedupedItems = uniqueByDigest(withinWindowItems);

  const enriched = dedupedItems.map((item) => ({
    ...item,
    companies: detectCompanies(item),
    themes: detectThemes(item),
    score: importanceScore(item),
    aiSummary: item.aiSummary ?? null,
    aiSummarySource: item.aiSummarySource ?? null,
  }));

  enriched.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;

    const rightTime = right.publishedAt ? new Date(right.publishedAt).getTime() : 0;
    const leftTime = left.publishedAt ? new Date(left.publishedAt).getTime() : 0;
    return rightTime - leftTime;
  });

  const preparedItems = enriched.slice(0, maxItems);

  return {
    items: preparedItems,
    stats: {
      inputItems,
      withinWindowItems: withinWindowItems.length,
      dedupedItems: dedupedItems.length,
      outputItems: preparedItems.length,
      filteredByAge: inputItems - withinWindowItems.length,
      filteredByDigest: withinWindowItems.length - dedupedItems.length,
      truncatedByLimit: Math.max(0, dedupedItems.length - preparedItems.length),
    },
  };
}

export function prepareItems(items: FeedItem[], maxItems: number, now = new Date()): FeedItem[] {
  const result = prepareItemsWithStats(items, maxItems, now);
  return result.items;
}

function groupItems(items: FeedItem[]): DigestGroup[] {
  const groups = new Map<string, Map<string, FeedItem[]>>();

  for (const item of items) {
    const companies = item.companies.length > 0 ? item.companies : [item.company || 'Other'];
    const primaryCompany = companies.find((company) => COMPANY_ORDER.includes(company)) ?? companies[0] ?? 'Other';
    const companyKey = primaryCompany || 'Other';
    const themes = item.themes.length > 0 ? item.themes : ['General'];
    const primaryTheme = themes[0] ?? 'General';

    const companyGroups = groups.get(companyKey) ?? new Map<string, FeedItem[]>();
    const current = companyGroups.get(primaryTheme) ?? [];
    current.push(item);
    companyGroups.set(primaryTheme, current);
    groups.set(companyKey, companyGroups);
  }

  const orderedCompanies = Array.from(groups.entries()).sort((a, b) => {
    const aIndex = COMPANY_ORDER.indexOf(a[0]);
    const bIndex = COMPANY_ORDER.indexOf(b[0]);
    if (aIndex === -1 && bIndex === -1) return a[0].localeCompare(b[0]);
    if (aIndex === -1) return 1;
    if (bIndex === -1) return -1;
    return aIndex - bIndex;
  });

  return orderedCompanies.map(([company, themeGroups]) => ({
    company,
    themes: Array.from(themeGroups.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([theme, companyItems]) => ({
        theme,
        items: companyItems.sort((left, right) => right.score - left.score || (new Date(right.publishedAt ?? 0).getTime() - new Date(left.publishedAt ?? 0).getTime())),
      })),
  }));
}

function buildDigestTitle(timeZone = 'UTC', now = new Date()): string {
  return `AI News Digest · ${now.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone,
  })}`;
}

export function formatEmptyDigestMarkdown(
  timeZone = 'UTC',
  now = new Date(),
  options: {
    sourceCount?: number;
    failedSourceCount?: number;
  } = {},
): string {
  const sourceCount = options.sourceCount ?? 0;
  const failedSourceCount = options.failedSourceCount ?? 0;
  const healthySourceCount = Math.max(0, sourceCount - failedSourceCount);

  return [
    `<b>${escapeHtml(buildDigestTitle(timeZone, now))}</b>`,
    'За последние 24 часа новых подходящих новостей не найдено.',
    `Проверено источников: ${sourceCount}. Успешно: ${healthySourceCount}. Ошибок: ${failedSourceCount}.`,
  ].join('\n\n');
}

function hashDigestItems(items: FeedItem[], summary: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        items.map((item) => [
          item.digestKey,
          item.score,
          item.publishedAt,
          item.companies,
          item.themes,
          item.aiSummary,
        ]),
      ) + `|${summary}`,
    )
    .digest('hex');
}

function compactDisplayTitle(title: string): string {
  return cleanText(title)
    .replace(/^[A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4}\s+/i, '')
    .replace(/^\d{1,2}\s+[A-Z][a-z]{2,8}\s+\d{4}\s+/i, '')
    .replace(/^(Announcements|Policy|Research|Products?|Company News)\s+/i, '')
    .trim();
}

function compactDetail(item: FeedItem): string {
  const title = compactDisplayTitle(item.title).toLowerCase();
  const candidates = [item.aiSummary, item.summary, item.content]
    .map((value) => compactDisplayTitle(cleanText(value)))
    .filter(Boolean);

  for (const candidate of candidates) {
    let detail = candidate;
    if (title && detail.toLowerCase() === title) {
      continue;
    }
    if (title && detail.toLowerCase().startsWith(title)) {
      detail = detail.slice(title.length).replace(/^[\s:,-]+/, '').trim();
    }
    if (detail) {
      return truncate(detail, 110);
    }
  }

  return '';
}

function renderItemLine(item: FeedItem): string {
  const detail = compactDetail(item);
  const sourceLabel = escapeHtml(item.sourceName);
  const title = escapeHtml(compactDisplayTitle(item.title));
  const url = escapeHtml(item.url);

  return `• <b>${title}</b> <i>(${sourceLabel})</i>${detail ? `\n  ${escapeHtml(detail)}` : ''}\n  <a href="${url}">Читать подробнее</a>`;
}

function renderHighlightLine(item: FeedItem): string {
  const detail = compactDetail(item);
  const title = escapeHtml(compactDisplayTitle(item.title));
  const url = escapeHtml(item.url);
  return `• <b>${title}</b>${detail ? ` — ${escapeHtml(detail)}` : ''} <a href="${url}">Читать подробнее</a>`;
}

function limitLines(lines: string[], maxLength: number): string[] {
  const result: string[] = [];
  let totalLength = 0;

  for (const line of lines) {
    const additionalLength = result.length === 0 ? line.length : line.length + 1;
    if (totalLength + additionalLength > maxLength) {
      const note = '<i>Сообщение сокращено, чтобы не превысить лимит Telegram.</i>';
      const noteLength = result.length === 0 ? note.length : note.length + 1;
      if (totalLength + noteLength <= maxLength) {
        result.push(note);
      }
      break;
    }

    result.push(line);
    totalLength += additionalLength;
  }

  return result;
}

export async function buildDigest(
  items: FeedItem[],
  sources: SourceConfig[],
  maxItems: number,
  timeZone = 'UTC',
): Promise<DigestResult> {
  const prepared = prepareItems(items, maxItems);
  const digestTitle = buildDigestTitle(timeZone);
  const importantItems = prepared.slice(0, Math.min(5, prepared.length));
  const summaries = await summarizeDigest({
    title: digestTitle,
    groups: groupItems(prepared),
    items: importantItems,
    sources,
  });

  const enriched = prepared.map((item) => ({
    ...item,
    aiSummary: summaries.itemSummaries[item.digestKey] ?? item.aiSummary ?? null,
    aiSummarySource: summaries.itemSummaries[item.digestKey] ? summaries.provider : item.aiSummarySource,
  }));

  const groups = groupItems(enriched);
  const hash = hashDigestItems(enriched, summaries.daySummary);

  return {
    title: digestTitle,
    summary: summaries.daySummary,
    groups,
    items: enriched,
    hash,
    generatedAt: new Date().toISOString(),
  };
}

export function formatDigestMarkdown(digest: DigestResult): string {
  const lines: string[] = [];
  lines.push(`<b>${escapeHtml(digest.title)}</b>`);
  lines.push('');
  lines.push('<b>Итог дня</b>');
  lines.push(escapeHtml(digest.summary));
  lines.push('');

  if (digest.items.length > 0) {
    lines.push('<b>Новости</b>');
    for (const item of digest.items) {
      lines.push(renderItemLine(item));
    }
    lines.push('');
  }

  lines.push(`<i>Generated at ${escapeHtml(digest.generatedAt)}</i>`);
  return limitLines(lines, TELEGRAM_MESSAGE_LIMIT).join('\n').trim();
}

export function digestToPlainText(digest: DigestResult): string {
  const lines: string[] = [];
  lines.push(digest.title);
  lines.push('');
  lines.push(digest.summary);
  lines.push('');
  for (const group of digest.groups) {
    lines.push(group.company);
    for (const theme of group.themes) {
      lines.push(`  ${theme.theme}`);
      for (const item of theme.items) {
        lines.push(`  - ${item.title} (${item.sourceName})`);
        if (item.aiSummary || item.summary) {
          lines.push(`    ${item.aiSummary || item.summary}`);
        }
      }
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

export function formatSourceFailureMarkdown(
  timeZone = 'UTC',
  now = new Date(),
  options: {
    sourceCount?: number;
    failedSources?: string[];
  } = {},
): string {
  const sourceCount = options.sourceCount ?? 0;
  const failedSources = options.failedSources ?? [];
  const lines = [
    `<b>${escapeHtml(buildDigestTitle(timeZone, now))}</b>`,
    '',
    'Не удалось собрать новости: все источники за этот запуск вернули ошибку.',
    '',
    `Проверено источников: ${sourceCount}. Ошибок: ${failedSources.length}.`,
  ];

  if (failedSources.length > 0) {
    lines.push('');
    lines.push('<b>Недоступные источники</b>');
    for (const sourceName of failedSources) {
      lines.push(`• ${escapeHtml(sourceName)}`);
    }
  }

  lines.push('');
  lines.push('Отправка обычного дайджеста пропущена, потому что данные не были получены.');
  return lines.join('\n').trim();
}

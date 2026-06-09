import type { DigestGroup, FeedItem, SourceConfig } from './types.ts';
import { cleanText, truncate } from './utils.ts';

type SummaryInput = {
  title: string;
  groups: DigestGroup[];
  items: FeedItem[];
  sources: SourceConfig[];
};

type SummaryOutput = {
  daySummary: string;
  itemSummaries: Record<string, string>;
  provider: 'openai' | 'local';
};

function stripTitlePrefix(title: string): string {
  return cleanText(title)
    .replace(/^[A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4}\s+/i, '')
    .replace(/^\d{1,2}\s+[A-Z][a-z]{2,8}\s+\d{4}\s+/i, '')
    .replace(/^(Announcements|Policy|Research|Products?|Company News)\s+/i, '')
    .trim();
}

function buildFallbackItemSummary(item: FeedItem): string {
  const title = stripTitlePrefix(item.title).toLowerCase();
  const sources = [item.aiSummary, item.summary, item.content]
    .map((value) => cleanText(value))
    .filter(Boolean);

  for (const source of sources) {
    let normalized = source.replace(/\s+/g, ' ').trim();
    if (!normalized) continue;
    if (normalized.toLowerCase() === title) continue;
    if (title && normalized.toLowerCase().startsWith(title)) {
      normalized = normalized.slice(title.length).replace(/^[\s:,-]+/, '').trim();
    }
    if (normalized) {
      return truncate(normalized, 120);
    }
  }

  return truncate(stripTitlePrefix(item.title), 120);
}

function fallbackDaySummary(input: SummaryInput): string {
  if (input.items.length === 0) {
    return 'За сутки не нашлось заметных новостей по выбранным источникам.';
  }

  const lead = input.groups
    .slice(0, 3)
    .flatMap((group) =>
      group.themes.slice(0, 1).map((themeGroup) => {
        const firstItem = themeGroup.items[0];
        if (!firstItem) return '';
        return `${group.company} · ${themeGroup.theme}: ${truncate(cleanText(firstItem.title), 90)}`;
      }),
    )
    .filter(Boolean);

  if (lead.length === 0) {
    return 'Новости есть, но их общая картина пока выглядит равномерной и без одного доминирующего сюжета.';
  }

  return `День выглядит так: ${lead.join('; ')}. Практически это означает, что развитие идёт сразу по нескольким фронтам, а не вокруг одного большого анонса.`;
}

function fallbackItemSummaries(items: FeedItem[]): Record<string, string> {
  const summaries: Record<string, string> = {};
  for (const item of items) {
    summaries[item.digestKey] = buildFallbackItemSummary(item);
  }

  return summaries;
}

async function summarizeWithOpenAI(input: SummaryInput): Promise<SummaryOutput> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const model = process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
  if (!apiKey) {
    return {
      daySummary: fallbackDaySummary(input),
      itemSummaries: fallbackItemSummaries(input.items.slice(0, 5)),
      provider: 'local',
    };
  }

  const storyLines = input.items.slice(0, 6).map((item) => {
    const context = [item.sourceName, item.company, item.themes.join(', '), item.summary || item.content || '']
      .filter(Boolean)
      .join(' | ');
    return `- ${item.digestKey}: ${item.title} | ${context}`;
  });

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'Ты редактор утреннего дайджеста новостей об ИИ. Пиши по-русски, кратко, нейтрально, без воды. Верни только JSON с полями daySummary и itemSummaries. daySummary должен быть коротким итогом дня в 2-4 предложениях. itemSummaries должен быть объектом digestKey -> краткое резюме для каждой важной новости. Для каждой новости дай одну короткую фразу по сути, без повторения заголовка, с главным фактом: что запустили, сколько привлекли, что открыли, что изменили.',
        },
        {
          role: 'user',
          content: [
            `Тема: ${input.title}`,
            `Источников: ${input.sources.length}`,
            'Важные новости:',
            storyLines.join('\n'),
            'Сформулируй краткий вывод для читателя, который следит за индустрией ИИ и хочет понять значение новостей для рынка и продуктов.',
          ].join('\n\n'),
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`OpenAI summary request failed: ${response.status} ${response.statusText}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  const content = payload.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new Error('OpenAI summary response was empty');
  }

  const parsed = JSON.parse(content) as {
    daySummary?: unknown;
    itemSummaries?: unknown;
  };

  const itemSummaries: Record<string, string> = {};
  if (parsed.itemSummaries && typeof parsed.itemSummaries === 'object' && !Array.isArray(parsed.itemSummaries)) {
    for (const [key, value] of Object.entries(parsed.itemSummaries as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) {
        itemSummaries[key] = value.trim();
      }
    }
  }

  return {
    daySummary: typeof parsed.daySummary === 'string' && parsed.daySummary.trim() ? parsed.daySummary.trim() : fallbackDaySummary(input),
    itemSummaries: Object.keys(itemSummaries).length > 0 ? itemSummaries : fallbackItemSummaries(input.items.slice(0, 5)),
    provider: 'openai',
  };
}

export async function summarizeDigest(input: SummaryInput): Promise<SummaryOutput> {
  const provider = process.env.SUMMARY_PROVIDER ?? 'auto';

  if (provider === 'local') {
    return {
      daySummary: fallbackDaySummary(input),
      itemSummaries: fallbackItemSummaries(input.items.slice(0, 5)),
      provider: 'local',
    };
  }

  if (provider === 'openai' || provider === 'auto') {
    try {
      return await summarizeWithOpenAI(input);
    } catch {
      // Fall back to local summary when the API is unavailable or returns malformed JSON.
    }
  }

  return {
    daySummary: fallbackDaySummary(input),
    itemSummaries: fallbackItemSummaries(input.items.slice(0, 5)),
    provider: 'local',
  };
}

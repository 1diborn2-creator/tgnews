export type SourceType = 'official' | 'media' | 'community';

export type SourceConfig = {
  id: string;
  name: string;
  company: string;
  type: SourceType;
  priority?: number;
  url: string;
  active?: boolean;
  format?: 'rss' | 'html';
  keywords?: string[];
};

export type FeedItem = {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceUrl: string;
  sourceType: SourceType;
  sourcePriority: number | null;
  company: string;
  title: string;
  url: string;
  publishedAt: string | null;
  summary: string;
  content: string;
  categories: string[];
  rawDateText: string | null;
  score: number;
  digestKey: string;
  companies: string[];
  themes: string[];
  aiSummary: string | null;
  aiSummarySource: 'openai' | 'local' | null;
};

export type DigestGroup = {
  company: string;
  themes: Array<{
    theme: string;
    items: FeedItem[];
  }>;
};

export type AppConfig = {
  telegramBotToken: string;
  telegramChatId: string;
  dailyTime: string;
  timezone: string;
  maxItems: number;
  dataDir: string;
  sourcesPath: string;
  newsStorePath: string;
  summaryProvider: 'auto' | 'openai' | 'local';
  openaiApiKey: string | null;
  openaiModel: string;
  dryRun: boolean;
};

export type StoredState = {
  lastRunAt: string | null;
  lastDigestHash: string | null;
  seen: Array<{
    digestKey: string;
    seenAt: string;
  }>;
};

export type DigestResult = {
  title: string;
  summary: string;
  groups: DigestGroup[];
  items: FeedItem[];
  hash: string;
  generatedAt: string;
};

export type StoredNewsItem = FeedItem & {
  firstCollectedAt: string;
  lastCollectedAt: string;
};

export type NewsStore = {
  updatedAt: string;
  items: StoredNewsItem[];
  runs: Array<{
    runAt: string;
    digestHash: string;
    totalCollected: number;
    freshCollected: number;
    digestItemCount: number;
  }>;
};

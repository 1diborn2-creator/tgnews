import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig, SourceConfig } from './types.ts';

function loadDotEnv(): void {
  const dotenvPath = resolve('.env');
  if (!existsSync(dotenvPath)) return;

  const lines = readFileSync(dotenvPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const equalsIndex = trimmed.indexOf('=');
    if (equalsIndex <= 0) continue;

    const key = trimmed.slice(0, equalsIndex).trim();
    const value = trimmed.slice(equalsIndex + 1).trim().replace(/^["']|["']$/g, '');
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadDotEnv();

function readEnv(name: string, fallback = ''): string {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : fallback;
}

function readIntEnv(name: string, fallback: number): number {
  const raw = readEnv(name);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): AppConfig {
  const dataDir = resolve(readEnv('DATA_DIR', './data'));
  const sourcesPath = resolve(readEnv('SOURCES_PATH', './sources.json'));
  const newsStorePath = resolve(readEnv('NEWS_STORE_PATH', resolve(dataDir, 'news-store.json')));
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }

  return {
    telegramBotToken: readEnv('TELEGRAM_BOT_TOKEN'),
    telegramChatId: readEnv('TELEGRAM_CHAT_ID'),
    dailyTime: readEnv('DAILY_TIME', '08:00'),
    timezone: readEnv('TIMEZONE', 'Europe/Madrid'),
    maxItems: readIntEnv('MAX_ITEMS', 10),
    dataDir,
    sourcesPath,
    newsStorePath,
    summaryProvider: (readEnv('SUMMARY_PROVIDER', 'auto') as AppConfig['summaryProvider']),
    openaiApiKey: readEnv('OPENAI_API_KEY') || null,
    openaiModel: readEnv('OPENAI_MODEL', 'gpt-4o-mini'),
    dryRun: readEnv('DRY_RUN', '0') === '1',
  };
}

export function loadSourcesConfig(pathname: string): SourceConfig[] {
  const fallback = JSON.parse(readFileSync(new URL('../sources.json', import.meta.url), 'utf8')) as SourceConfig[];
  if (!existsSync(pathname)) {
    return fallback.filter((source) => source.active !== false);
  }

  const parsed = JSON.parse(readFileSync(pathname, 'utf8')) as SourceConfig[];
  const normalized = parsed
    .map((source) => ({ ...source, active: source.active !== false }))
    .filter((source) => source.active);

  if (normalized.length === 0) {
    return fallback.filter((source) => source.active !== false);
  }

  return normalized;
}

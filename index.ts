import { resolve } from 'node:path';
import { runTelegramBot } from './bot.ts';
import { collectFeedItems } from './rss.ts';
import { buildDigest, formatDigestMarkdown, formatEmptyDigestMarkdown, formatSourceFailureMarkdown, prepareItemsWithStats } from './digest.ts';
import { loadConfig, loadSourcesConfig } from './config.ts';
import {
  filterAlreadySeen,
  loadNewsStore,
  loadState,
  markDigestSent,
  mergeNewsStore,
  mergeSeenEntries,
  pruneState,
  saveNewsStore,
  saveState,
} from './store.ts';
import { sendTelegramMessage } from './telegram.ts';
import { sha256 } from './utils.ts';

type RunMode = 'daemon' | 'once' | 'preview';

let activeDigestRun: Promise<void> | null = null;

function parseMode(argv: string[]): RunMode {
  const mode = argv[2] ?? 'daemon';
  if (mode === 'once' || mode === 'preview') {
    return mode;
  }

  return 'daemon';
}

function zonedParts(date: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);

  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value])) as Record<string, string>;
}

function getOffsetMs(date: Date, timeZone: string): number {
  const parts = zonedParts(date, timeZone);
  const zonedAsUtc = Date.UTC(
    Number.parseInt(parts.year ?? '1970', 10),
    Number.parseInt(parts.month ?? '1', 10) - 1,
    Number.parseInt(parts.day ?? '1', 10),
    Number.parseInt(parts.hour ?? '0', 10),
    Number.parseInt(parts.minute ?? '0', 10),
    Number.parseInt(parts.second ?? '0', 10),
  );

  return zonedAsUtc - date.getTime();
}

function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  let candidate = new Date(utcGuess);
  let offset = getOffsetMs(candidate, timeZone);
  candidate = new Date(utcGuess - offset);
  const secondOffset = getOffsetMs(candidate, timeZone);
  if (secondOffset !== offset) {
    candidate = new Date(utcGuess - secondOffset);
  }

  return candidate;
}

function nextRunDelayMs(dailyTime: string, timezone: string): number {
  const [hoursText, minutesText] = dailyTime.split(':');
  const hours = Number.parseInt(hoursText ?? '8', 10);
  const minutes = Number.parseInt(minutesText ?? '0', 10);

  const now = new Date();
  const currentParts = zonedParts(now, timezone);
  const currentYear = Number.parseInt(currentParts.year ?? '1970', 10);
  const currentMonth = Number.parseInt(currentParts.month ?? '1', 10);
  const currentDay = Number.parseInt(currentParts.day ?? '1', 10);
  const targetHour = Number.isFinite(hours) ? hours : 8;
  const targetMinute = Number.isFinite(minutes) ? minutes : 0;

  let target = zonedTimeToUtc(currentYear, currentMonth, currentDay, targetHour, targetMinute, 0, timezone);
  if (target.getTime() <= now.getTime()) {
    const nextDayUtc = new Date(Date.UTC(currentYear, currentMonth - 1, currentDay + 1));
    target = zonedTimeToUtc(
      nextDayUtc.getUTCFullYear(),
      nextDayUtc.getUTCMonth() + 1,
      nextDayUtc.getUTCDate(),
      targetHour,
      targetMinute,
      0,
      timezone,
    );
  }

  let delay = target.getTime() - now.getTime();
  if (delay <= 0) {
    delay += 24 * 60 * 60 * 1000;
  }

  return delay;
}

function createRunLogger(label: string): Pick<Console, 'log' | 'warn' | 'error'> {
  const prefix = `[${label}]`;
  return {
    log: (...args: unknown[]) => console.log(prefix, ...args),
    warn: (...args: unknown[]) => console.warn(prefix, ...args),
    error: (...args: unknown[]) => console.error(prefix, ...args),
  };
}

function formatSourceSummary(results: Array<{ sourceName: string; status: 'ok' | 'error'; itemCount: number }>): string {
  if (results.length === 0) {
    return 'источники не заданы';
  }

  return results
    .map((result) => (result.status === 'ok' ? `${result.sourceName}=${result.itemCount}` : `${result.sourceName}=ошибка`))
    .join(', ');
}

export async function runOnce(mode: RunMode, options: { persistState: boolean; label?: string }): Promise<void> {
  const config = loadConfig();
  const sources = loadSourcesConfig(config.sourcesPath);
  const statePath = resolve(config.dataDir, 'state.json');
  const newsStore = loadNewsStore(config.newsStorePath);
  let state = pruneState(loadState(config.dataDir), 7);
  const logger = createRunLogger(options.label ?? mode);
  const runStartedAt = new Date().toISOString();

  logger.log(`Старт сбора: ${runStartedAt}`);
  const collection = await collectFeedItems(sources);
  const allItems = collection.items;
  const sourceResults = collection.sources;
  const failedSources = sourceResults.filter((result) => result.status === 'error');
  const sourceSummary = formatSourceSummary(sourceResults);
  logger.log(`Собрано по источникам: ${sourceSummary}`);
  if (failedSources.length > 0) {
    for (const failed of failedSources) {
      logger.warn(`Источник упал: ${failed.sourceName} (${failed.sourceId}) - ${failed.errorMessage ?? 'unknown error'}`);
    }
  }

  const allSourcesFailed = sourceResults.length > 0 && failedSources.length === sourceResults.length;
  if (allSourcesFailed) {
    const failureMessage = formatSourceFailureMarkdown(config.timezone, new Date(runStartedAt), {
      sourceCount: sourceResults.length,
      failedSources: failedSources.map((source) => source.sourceName),
    });

    logger.error('Все источники завершились ошибкой. Обычный дайджест не будет собран.');
    if (mode === 'preview' || config.dryRun) {
      process.stdout.write(`${failureMessage}\n`);
    } else {
      if (!config.telegramBotToken || !config.telegramChatId) {
        throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required for sending source failure notifications');
      }

      await sendTelegramMessage(config.telegramBotToken, config.telegramChatId, failureMessage);
    }

    if (options.persistState && mode !== 'preview' && !config.dryRun) {
      state.lastRunAt = runStartedAt;
      saveState(config.dataDir, state);
    }

    const statusLine = options.persistState
      ? `Состояние сохранено: ${statePath}`
      : 'Изменения состояния не сохранены';

    process.stdout.write(
      `\n${statusLine}\nСобрано новостей: ${allItems.length}\nОтправлено новостей: 0\nСтатус: все источники недоступны, отправлено уведомление об ошибке\n`,
    );
    return;
  }

  const freshItems = filterAlreadySeen(allItems, state);
  const prepared = prepareItemsWithStats(freshItems, config.maxItems);
  const filteredBySeen = allItems.length - freshItems.length;
  logger.log(
    `Фильтрация: всего=${allItems.length}, новые=${freshItems.length}, уже видели=${filteredBySeen}, ` +
      `за 24ч=${prepared.stats.withinWindowItems}, вне окна=${prepared.stats.filteredByAge}, дубли=${prepared.stats.filteredByDigest}, ` +
      `после лимита=${prepared.stats.truncatedByLimit}, к отправке=${prepared.items.length}`,
  );

  if (prepared.items.length === 0) {
    const emptyDigestMessage = formatEmptyDigestMarkdown(config.timezone, new Date(runStartedAt), {
      sourceCount: sourceResults.length,
      failedSourceCount: failedSources.length,
    });

    logger.log('Пустой дайджест: после фильтрации нечего отправлять, отправка в Telegram будет пропущена.');
    if (mode === 'preview' || config.dryRun) {
      process.stdout.write(`${emptyDigestMessage}\n`);
    }

    if (options.persistState && mode !== 'preview' && !config.dryRun) {
      state.lastRunAt = runStartedAt;
      saveState(config.dataDir, state);
    }

    const statusLine = options.persistState
      ? `Состояние сохранено: ${statePath}`
      : 'Изменения состояния не сохранены';

    process.stdout.write(
      `\n${statusLine}\nСобрано новостей: ${allItems.length}\nОтправлено новостей: 0\nСтатус: подходящих новостей не найдено, отправка пропущена\n`,
    );
    return;
  }

  const digest = await buildDigest(freshItems, sources, config.maxItems, config.timezone);
  const digestHash = sha256(digest.hash);
  const markdown = formatDigestMarkdown(digest);

  if (mode === 'preview' || config.dryRun) {
    process.stdout.write(`${markdown}\n`);
  } else {
    if (!config.telegramBotToken || !config.telegramChatId) {
      throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required for sending');
    }

    await sendTelegramMessage(config.telegramBotToken, config.telegramChatId, markdown);
  }

  if (options.persistState && mode !== 'preview' && !config.dryRun) {
    state = mergeSeenEntries(state, freshItems.map((item) => item.digestKey));
    state = markDigestSent(state, digestHash);
    saveState(config.dataDir, state);

    const updatedStore = mergeNewsStore(newsStore, allItems, digest.generatedAt, digestHash, digest.items.length, freshItems.length);
    saveNewsStore(config.newsStorePath, updatedStore);
  }

  const statusLine = options.persistState
    ? `Состояние сохранено: ${statePath}`
    : 'Изменения состояния не сохранены';

  process.stdout.write(
    `\n${statusLine}\nСобрано новостей: ${allItems.length}\nОтправлено новостей: ${digest.items.length}\nХеш дайджеста: ${digestHash}\n`,
  );
  logger.log(
    `Отправлено: ${digest.items.length} новостей. Главное: ${digest.items
      .slice(0, 3)
      .map((item) => item.title)
      .join(' | ')}`,
  );
}

async function runDigestLocked(label: string): Promise<void> {
  if (activeDigestRun) {
    throw new Error(`Digest run is already in progress (${label})`);
  }

  activeDigestRun = (async () => {
    try {
      await runOnce('once', { persistState: true, label });
    } finally {
      activeDigestRun = null;
    }
  })();

  try {
    await activeDigestRun;
  } catch (error) {
    console.error(`[${label}] digest run failed`, error);
    throw error;
  }
}

async function main(): Promise<void> {
  const mode = parseMode(process.argv);

  if (mode === 'daemon') {
    const config = loadConfig();
    if (!config.dryRun && (!config.telegramBotToken || !config.telegramChatId)) {
      throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required for daemon mode');
    }

    const run = async (): Promise<void> => {
      try {
        await runDigestLocked('schedule');
      } catch (error) {
        console.error(error);
      }
    };

    await run();
    const delay = nextRunDelayMs(config.dailyTime, config.timezone);
    setTimeout(function schedule() {
      run()
        .catch((error) => console.error(error))
        .finally(() => {
          const nextDelay = nextRunDelayMs(config.dailyTime, config.timezone);
          setTimeout(schedule, nextDelay);
        });
    }, delay);

    console.log(`Scheduler armed for ${config.dailyTime} ${config.timezone}`);

    if (!config.dryRun && config.telegramBotToken && config.telegramChatId) {
      void runTelegramBot({
        token: config.telegramBotToken,
        chatId: config.telegramChatId,
        onDigestRequested: async () => {
          await runDigestLocked('manual');
        },
      }).catch((error) => {
        console.error('Telegram bot stopped unexpectedly:', error);
      });
    }

    return;
  }

  await runOnce(mode, { persistState: mode !== 'preview' });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

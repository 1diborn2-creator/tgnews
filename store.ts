import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { FeedItem, NewsStore, StoredNewsItem, StoredState } from './types.ts';

export const NEWS_STORE_RETENTION_DAYS = 3;

const DEFAULT_STATE: StoredState = {
  lastRunAt: null,
  lastDigestHash: null,
  seen: [],
};

export function stateFilePath(dataDir: string): string {
  return resolve(dataDir, 'state.json');
}

export function loadState(dataDir: string): StoredState {
  const path = stateFilePath(dataDir);
  if (!existsSync(path)) {
    return structuredClone(DEFAULT_STATE);
  }

  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredState;
    return {
      lastRunAt: parsed.lastRunAt ?? null,
      lastDigestHash: parsed.lastDigestHash ?? null,
      seen: Array.isArray(parsed.seen) ? parsed.seen : [],
    };
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}

export function saveState(dataDir: string, state: StoredState): void {
  const path = stateFilePath(dataDir);
  const tempPath = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  const payload = JSON.stringify(state, null, 2);
  writeFileSync(tempPath, payload, 'utf8');
  renameSync(tempPath, path);
}

export function pruneState(state: StoredState, maxAgeDays = 7): StoredState {
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - maxAgeMs;

  return {
    ...state,
    seen: state.seen.filter((entry) => {
      const seenAt = new Date(entry.seenAt).getTime();
      return Number.isFinite(seenAt) && seenAt >= cutoff;
    }),
  };
}

export function mergeSeenEntries(state: StoredState, digestKeys: string[]): StoredState {
  const seen = new Map(state.seen.map((entry) => [entry.digestKey, entry.seenAt]));
  const now = new Date().toISOString();
  for (const digestKey of digestKeys) {
    seen.set(digestKey, now);
  }

  return {
    ...state,
    seen: Array.from(seen.entries()).map(([digestKey, seenAt]) => ({ digestKey, seenAt })),
  };
}

export function filterAlreadySeen<T extends { digestKey: string }>(items: T[], state: StoredState): T[] {
  const seen = new Set(state.seen.map((entry) => entry.digestKey));
  return items.filter((item) => !seen.has(item.digestKey));
}

export function markDigestSent(state: StoredState, hash: string): StoredState {
  return {
    ...state,
    lastRunAt: new Date().toISOString(),
    lastDigestHash: hash,
  };
}

export function newsStoreFilePath(pathname: string): string {
  return resolve(pathname);
}

const DEFAULT_NEWS_STORE: NewsStore = {
  updatedAt: new Date(0).toISOString(),
  items: [],
  runs: [],
};

function pruneStoredItems(items: StoredNewsItem[], cutoffMs: number): StoredNewsItem[] {
  return items.filter((item) => {
    const lastCollectedAt = new Date(item.lastCollectedAt).getTime();
    if (Number.isFinite(lastCollectedAt)) {
      return lastCollectedAt >= cutoffMs;
    }

    const firstCollectedAt = new Date(item.firstCollectedAt).getTime();
    return Number.isFinite(firstCollectedAt) && firstCollectedAt >= cutoffMs;
  });
}

export function pruneNewsStore(store: NewsStore, retentionDays = NEWS_STORE_RETENTION_DAYS, now = new Date()): NewsStore {
  const cutoffMs = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  return {
    updatedAt: store.updatedAt,
    items: pruneStoredItems(store.items, cutoffMs),
    runs: store.runs.filter((run) => {
      const runAt = new Date(run.runAt).getTime();
      return Number.isFinite(runAt) && runAt >= cutoffMs;
    }),
  };
}

export function loadNewsStore(pathname: string): NewsStore {
  const path = newsStoreFilePath(pathname);
  if (!existsSync(path)) {
    return structuredClone(DEFAULT_NEWS_STORE);
  }

  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<NewsStore> & {
      items?: Array<Partial<StoredNewsItem>>;
    };

    return pruneNewsStore(
      {
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
      items: Array.isArray(parsed.items)
        ? parsed.items.map((item) => ({
            ...item,
            firstCollectedAt: item.firstCollectedAt ?? item.lastCollectedAt ?? new Date(0).toISOString(),
            lastCollectedAt: item.lastCollectedAt ?? item.firstCollectedAt ?? new Date(0).toISOString(),
            companies: Array.isArray(item.companies) ? item.companies : [],
            themes: Array.isArray(item.themes) ? item.themes : [],
            aiSummary: typeof item.aiSummary === 'string' ? item.aiSummary : null,
            aiSummarySource:
              item.aiSummarySource === 'openai' || item.aiSummarySource === 'local' ? item.aiSummarySource : null,
          })) as StoredNewsItem[]
        : [],
      runs: Array.isArray(parsed.runs) ? parsed.runs : [],
      },
    );
  } catch {
    return structuredClone(DEFAULT_NEWS_STORE);
  }
}

export function saveNewsStore(pathname: string, store: NewsStore): void {
  const path = newsStoreFilePath(pathname);
  const tempPath = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  const payload = JSON.stringify(pruneNewsStore(store), null, 2);
  writeFileSync(tempPath, payload, 'utf8');
  renameSync(tempPath, path);
}

export function mergeNewsStore(
  store: NewsStore,
  items: FeedItem[],
  runAt: string,
  digestHash: string,
  digestItemCount: number,
  freshCollected: number,
): NewsStore {
  const byKey = new Map(store.items.map((item) => [item.digestKey, item]));

  for (const item of items) {
    const storedItem: StoredNewsItem = {
      ...item,
      firstCollectedAt: runAt,
      lastCollectedAt: runAt,
    };
    const existing = byKey.get(item.digestKey);
    if (existing) {
      byKey.set(item.digestKey, {
        ...existing,
        ...storedItem,
        firstCollectedAt: existing.firstCollectedAt,
        lastCollectedAt: runAt,
      });
    } else {
      byKey.set(item.digestKey, storedItem);
    }
  }

  return pruneNewsStore({
    updatedAt: runAt,
    items: Array.from(byKey.values()),
    runs: [
      ...store.runs,
      {
        runAt,
        digestHash,
        totalCollected: items.length,
        freshCollected,
        digestItemCount,
      },
    ],
  });
}

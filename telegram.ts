import { chunkByLength, escapeHtml, safeUrl } from './utils.ts';

const TELEGRAM_LIMIT = 3900;
const TELEGRAM_TIMEOUT_MS = 15_000;
const TELEGRAM_MAX_ATTEMPTS = 4;
const TELEGRAM_BASE_RETRY_DELAY_MS = 1000;

type TelegramSendResult = {
  retryAfterMs: number | null;
  body: string;
};

async function readTelegramError(response: Response): Promise<TelegramSendResult> {
  const body = await response.text().catch(() => '');
  let retryAfterMs: number | null = null;

  try {
    const parsed = JSON.parse(body) as {
      parameters?: { retry_after?: number };
      retry_after?: number;
      description?: string;
    };

    const retryAfterSeconds = parsed.parameters?.retry_after ?? parsed.retry_after;
    if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
      retryAfterMs = retryAfterSeconds * 1000;
    }
  } catch {
    // Ignore malformed Telegram error bodies.
  }

  return { retryAfterMs, body };
}

function isRetryableTelegramStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

function isRetryableError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || /fetch|network|timeout/i.test(error.message);
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendTelegramChunk(token: string, chatId: string, message: string): Promise<void> {
  for (let attempt = 1; attempt <= TELEGRAM_MAX_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);

    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });

      if (response.ok) {
        return;
      }

      const { retryAfterMs, body } = await readTelegramError(response);
      if (!isRetryableTelegramStatus(response.status) || attempt === TELEGRAM_MAX_ATTEMPTS) {
        throw new Error(`Telegram send failed: ${response.status} ${response.statusText}${body ? ` | ${body}` : ''}`);
      }

      const delayMs = retryAfterMs ?? TELEGRAM_BASE_RETRY_DELAY_MS * 2 ** (attempt - 1);
      await sleep(delayMs);
    } catch (error) {
      if (!isRetryableError(error) || attempt === TELEGRAM_MAX_ATTEMPTS) {
        throw error;
      }

      const delayMs = TELEGRAM_BASE_RETRY_DELAY_MS * 2 ** (attempt - 1);
      await sleep(delayMs);
    } finally {
      clearTimeout(timeout);
    }
  }
}

export async function sendTelegramMessage(token: string, chatId: string, message: string): Promise<void> {
  const chunks = splitTelegramMessage(message);
  for (const [index, chunk] of chunks.entries()) {
    const text = chunks.length > 1 ? appendChunkHeader(chunk, index + 1, chunks.length) : chunk;
    await sendTelegramChunk(token, chatId, text);
  }
}

function appendChunkHeader(message: string, index: number, total: number): string {
  return `<b>Part ${index}/${total}</b>\n\n${message}`;
}

function splitTelegramMessage(message: string): string[] {
  if (message.length <= TELEGRAM_LIMIT) {
    return [message];
  }

  const paragraphs = message.split('\n\n');
  const chunks = chunkByLength(paragraphs, TELEGRAM_LIMIT);
  return chunks.length > 0 ? chunks : [message.slice(0, TELEGRAM_LIMIT)];
}

export function telegramLink(url: string, title: string): string {
  return `<a href="${escapeHtml(safeUrl(url))}">${escapeHtml(title)}</a>`;
}

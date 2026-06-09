import { sendTelegramMessage } from './telegram.ts';

type TelegramUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    chat?: { id: number | string; type?: string };
    from?: { id: number; username?: string; first_name?: string; last_name?: string };
  };
};

type TelegramBotOptions = {
  token: string;
  chatId: string;
  onDigestRequested: (context: {
    command: string;
    chatId: string;
    userName: string | null;
  }) => Promise<void>;
  logger?: Pick<Console, 'log' | 'error' | 'warn'>;
};

type TelegramMeResponse = {
  ok: boolean;
  result?: {
    username?: string;
  };
};

const TELEGRAM_LONG_POLL_TIMEOUT_SECONDS = 30;
const TELEGRAM_UPDATE_LIMIT = 100;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getBotUsername(token: string): Promise<string | null> {
  const response = await fetch(`https://api.telegram.org/bot${token}/getMe`);
  if (!response.ok) {
    return null;
  }

  const payload = (await response.json()) as TelegramMeResponse;
  return payload.ok ? payload.result?.username ?? null : null;
}

async function fetchUpdates(token: string, offset: number): Promise<TelegramUpdate[]> {
  const url = new URL(`https://api.telegram.org/bot${token}/getUpdates`);
  url.searchParams.set('timeout', String(TELEGRAM_LONG_POLL_TIMEOUT_SECONDS));
  url.searchParams.set('limit', String(TELEGRAM_UPDATE_LIMIT));
  url.searchParams.set('offset', String(offset));
  url.searchParams.set('allowed_updates', JSON.stringify(['message']));

  const response = await fetch(url);
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Telegram getUpdates failed: ${response.status} ${response.statusText}${body ? ` | ${body}` : ''}`);
  }

  const payload = (await response.json()) as { ok?: boolean; result?: TelegramUpdate[] };
  return Array.isArray(payload.result) ? payload.result : [];
}

function parseCommand(text: string, botUsername: string | null): string | null {
  const firstToken = text.trim().split(/\s+/)[0];
  if (!firstToken) return null;

  const match = firstToken.match(/^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?$/);
  if (!match) return null;

  const command = match[1]?.toLowerCase() ?? null;
  const mention = match[2]?.toLowerCase() ?? null;
  if (!command) return null;
  if (mention && botUsername && mention !== botUsername.toLowerCase()) {
    return null;
  }

  return command;
}

function buildHelpText(): string {
  return [
    '<b>Команды бота</b>',
    '',
    '/digest - запустить дайджест вручную',
    '/help - показать список команд',
    '',
    'Дайджест отправляется в этот же чат.',
  ].join('\n');
}

export async function runTelegramBot(options: TelegramBotOptions): Promise<void> {
  const botUsername = await getBotUsername(options.token).catch(() => null);
  const logger = options.logger ?? console;
  let offset = 0;

  logger.log(`Telegram bot polling started${botUsername ? ` as @${botUsername}` : ''}`);

  while (true) {
    try {
      const updates = await fetchUpdates(options.token, offset);

      for (const update of updates) {
        offset = Math.max(offset, update.update_id + 1);

        const message = update.message;
        if (!message?.text) continue;

        const chatId = String(message.chat?.id ?? '');
        if (chatId !== options.chatId) continue;

        const command = parseCommand(message.text, botUsername);
        if (!command) continue;

        const userName = message.from?.username
          ? `@${message.from.username}`
          : [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ').trim() || null;

        if (command === 'help' || command === 'start') {
          await sendTelegramMessage(options.token, chatId, buildHelpText());
          continue;
        }

        if (command === 'digest' || command === 'run') {
          await sendTelegramMessage(options.token, chatId, 'Запускаю дайджест.');
          try {
            await options.onDigestRequested({
              command,
              chatId,
              userName,
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : 'unknown error';
            await sendTelegramMessage(options.token, chatId, `Не удалось запустить дайджест: ${message}`);
          }
        }
      }
    } catch (error) {
      logger.error('Telegram bot polling error:', error);
      await sleep(2000);
    }
  }
}

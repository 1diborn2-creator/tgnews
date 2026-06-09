import { createHash } from 'node:crypto';

const HTML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, ' ');
}

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (_, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const codePoint = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : _;
      }

      if (entity.startsWith('#')) {
        const codePoint = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : _;
      }

      return HTML_ENTITY_MAP[entity] ?? _;
    });
}

export function cleanText(value: string | null | undefined): string {
  if (!value) return '';
  return normalizeWhitespace(decodeHtmlEntities(stripHtml(value)));
}

export function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function chunkByLength(lines: string[], maxLength: number): string[] {
  const chunks: string[] = [];
  let current = '';

  for (const line of lines) {
    const separator = current.length === 0 ? '' : '\n';
    if (current.length + separator.length + line.length > maxLength) {
      if (current) chunks.push(current);
      current = line;
      continue;
    }

    current += separator + line;
  }

  if (current) chunks.push(current);
  return chunks;
}

export function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Ignore invalid URLs and return the original string.
  }

  return url;
}

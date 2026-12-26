import { readFileSync } from 'node:fs';
import { join } from 'node:path';
export const SOUL_FILE = 'SOUL.md';
/** Strip the legacy wrapper on import and Cloud generation. */
const SOUL_TAG_PATTERN = /<\/?soul\b[^>]*>/gi;
/** Reads legacy soul content without adopting the agent's identity or creating files. */
export function readSoul(soulDirectory: string): string | null {
  let content: string;
  try {
    content = readFileSync(join(soulDirectory, SOUL_FILE), 'utf-8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  const sanitized = stripSoulTags(content);
  return sanitized.trim().length === 0 ? null : sanitized;
}

export function stripSoulTags(content: string): string {
  let previous: string;
  do {
    previous = content;
    content = content.replace(SOUL_TAG_PATTERN, '');
  } while (content !== previous);
  return content;
}

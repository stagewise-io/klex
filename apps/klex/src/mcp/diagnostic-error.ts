import { scrubCredentials } from '@stagewise/logger';

/** Error name and message with bearer tokens and credentials redacted. */
export function safeDiagnosticError(error: unknown): {
  name: string;
  message: string;
} {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  return {
    name,
    message: scrubCredentials(message)
      .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
      .replace(
        /(["']?(?:authorization|access_token|client_assertion)["']?\s*[:=]\s*["']?)[^\s,"';]+/gi,
        '$1[REDACTED]',
      ),
  };
}

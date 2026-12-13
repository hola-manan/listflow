/**
 * The one rule for masking secrets in text that leaves this machine for a
 * third party (prompts, Side Ask transcripts, turns sent to the sorter).
 * Pattern-based: it catches common key shapes, not every secret.
 */
const SECRET_PATTERN = /\b(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g;
export const REDACTED = '[REDACTED]';

export function redactSecrets(text: string): string {
  return text.replace(SECRET_PATTERN, REDACTED);
}

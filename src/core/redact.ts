/**
 * The one rule for masking secrets in text that leaves this machine for a
 * third party (prompts, Side Ask transcripts, turns sent to the sorter).
 * Pattern-based: it catches common key shapes, not every secret.
 */
const SECRET_PATTERN = new RegExp([
  /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/.source, // Anthropic / OpenAI style keys, AWS access key ids
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/.source, // GitHub tokens
  /\bAIza[0-9A-Za-z_-]{30,}\b/.source, // Google API keys
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/.source, // Slack tokens
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/.source, // private keys (to the end if cut off)
].join('|'), 'g');
export const REDACTED = '[REDACTED]';

export function redactSecrets(text: string): string {
  return text.replace(SECRET_PATTERN, REDACTED);
}

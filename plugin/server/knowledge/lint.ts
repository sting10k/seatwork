import { hasSecret } from "../redact";

/** What the district refuses in the sentences and dates a seat writes. */

/** Why a sentence cannot be kept, or null: of its length, with no control character and no secret. */
export function lintSentence(text: string, least: number, most: number): string | null {
  if (/[\u0000-\u001f\u007f]/.test(text)) return "it holds a control character";
  if (text.length < least) return "it is too short to say anything";
  if (text.length > most) return `it is ${text.length} characters, past ${most}: say it in one shorter sentence`;
  if (hasSecret(text)) return "it holds a secret";
  return null;
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** An ISO date or ISO time with its zone as an instant; null for anything else, such as a day its month lacks. */
export function isoTime(raw: string): Date | null {
  const match = ISO.exec(raw.trim());
  if (!match) return null;
  const [year, month, day] = match.slice(1, 4).map(Number);
  // the engine rolls 2026-02-30 over into March: the day must be one its month has
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const at = new Date(raw.trim());
  return Number.isNaN(at.getTime()) ? null : at;
}

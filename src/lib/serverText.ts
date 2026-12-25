// The server's errors and warnings in the language of the interface. The answer carries a
// code and its values next to the English text (server/messages.ts). The text is looked up
// by the code, never by the wording. A code that the language files do not have, from a
// newer server, shows the English text.
import { t, type Key } from './i18n.ts';

type Coded = { code?: unknown; params?: unknown };

/** The text of a code, otherwise `fallback`. */
export function serverText(coded: Coded | null | undefined, fallback: string): string {
  if (typeof coded?.code !== 'string') return fallback;
  const key = `serverText.${coded.code}`;
  const text = t(key as Key, (coded.params ?? {}) as Record<string, string | number>);
  return text === key ? fallback : text;
}

/** The text of an error answer. Empty when it has none. */
export function serverError(body: any): string {
  return serverText(body, typeof body?.error === 'string' ? body.error : '');
}

/** `warningCodes` has the same order as `warnings`. */
export function cardWarnings(card: { warnings?: string[]; warningCodes?: Coded[] }): string[] {
  return (card.warnings ?? []).map((text, i) => serverText(card.warningCodes?.[i], text));
}

/** Somebody else changed the file in the meantime. Read from the answer, never from
   its text. Other 409s, such as a comment that is gone, have no `diskMtime`. */
export function isFileConflict(err: any): boolean {
  return err?.status === 409 && typeof err.body?.diskMtime === 'number';
}

// The colour of a value on the card (the left edge) and in the list view (the dot).
// server/client-state-test.ts compares the keys with the server's VALID_PRIORITIES, so that
// a new value cannot lose its colour unnoticed.
//
// A Map and not an object: the value comes from a file, and an object also answers to
// `constructor`.
import { englishValue } from './fieldValues.ts';

export const PRIORITY_STRIPE: ReadonlyMap<string, string> = new Map([
  ['high', 'bg-(--prio-high)'],
  ['medium', 'bg-(--prio-medium)'],
  ['low', 'bg-(--prio-low)'],
]);

export const VALUE_DOTS: ReadonlyMap<string, string> = new Map([
  ['high', '#EF4444'],
  ['medium', '#F59E0B'],
  ['low', '#10B981'],
]);

// The edge uses the first word of the value: `high (see below)` gets a colour, and the
// card's warning tells what is wrong.
export function priorityStripeClass(value: string | null | undefined): string | null {
  return PRIORITY_STRIPE.get(englishValue((value || '').split(' ')[0])) ?? null;
}

export function valueDotColor(value: string | null | undefined): string | null {
  return VALUE_DOTS.get(englishValue(value)) ?? null;
}

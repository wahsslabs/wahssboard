// From the value of a field to its label. The values (high, story, human …) are data: they
// are in PLAN.md and are sent as they are. Only the label is translated. Who a card is assigned
// to is in lib/assigned.ts.
import { englishValue } from './fieldValues.ts';
import { t, type Key } from './i18n.ts';

const PRIORITY: { value: string; key: Key }[] = [
  { value: 'high', key: 'priority.high' },
  { value: 'medium', key: 'priority.medium' },
  { value: 'low', key: 'priority.low' },
];

const TYPE: { value: string; key: Key }[] = [
  { value: 'story', key: 'type.story' },
  { value: 'task', key: 'type.task' },
  { value: 'bug', key: 'type.bug' },
  { value: 'discuss', key: 'type.discuss' },
  { value: 'design', key: 'type.design' },
];

const options = (list: { value: string; key: Key }[]) => list.map(o => ({ value: o.value, label: t(o.key) }));
export const priorityOptions = () => options(PRIORITY);
export const typeOptions = () => options(TYPE);
// The sizes are the same in every language.
export const sizeOptions = () => ['XS', 'S', 'M', 'L', 'XL'].map(value => ({ value, label: value }));

// Null for an unknown value: the caller then shows it as it is in the file.
const label = (list: { value: string; key: Key }[], value: string | null | undefined) => {
  const found = list.find(o => o.value === englishValue(value));
  return found ? t(found.key) : null;
};
export const priorityLabel = (value: string | null | undefined) => label(PRIORITY, value);
export const typeLabel = (value: string | null | undefined) => label(TYPE, value);

// Makes the card's own value one of the options. <select> compares exactly: a value that
// matches none is shown as the first option ("none") although the card has a value.
//
// - If only the case differs (`- **Type:** Bug`) the option gets the card's spelling as its
//   value. The line in the file is then not rewritten.
// - An unknown value (`XXL`) is added as a disabled option.
export function withUnknownOption(options: { value: string; label: string; disabled?: boolean }[], currentValue: string): { value: string; label: string; disabled?: boolean }[] {
  if (!currentValue || options.some(o => o.value === currentValue)) return options;
  const same = options.findIndex(o => o.value.toLowerCase() === currentValue.toLowerCase());
  if (same >= 0) return options.map((o, i) => (i === same ? { ...o, value: currentValue } : o));
  return [...options, { value: currentValue, label: t('panel.unknownValue', { value: currentValue }), disabled: true }];
}

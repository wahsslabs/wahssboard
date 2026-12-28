// Who can be assigned a card. One list, the people and agents (lib/team.ts), from
// which the panel, the filter and the settings get theirs.
import { NO_NAMES, BUILT_IN_IDS, knownMember, nameOf, type Team } from './team.ts';
import { englishValue } from './fieldValues.ts';
import { t } from './i18n.ts';

// The same as VALID_ASSIGNED in server/fields.ts. server/client-state-test.ts fails if they differ.
export const ASSIGNED_VALUES = BUILT_IN_IDS;

// The filter's value for cards without an assignee. It is never a value on a card.
export const ASSIGNED_NONE_FILTER = 'ingen';

export function assignedOptions(team: Team = NO_NAMES) {
  return [...team.values()].map(m => ({ value: m.id, icon: m.icon, label: nameOf(m) }));
}

// Null when the value is empty or unknown.
export function assignedEntry(value: string | null | undefined, team: Team = NO_NAMES) {
  if (!value) return null;
  const m = knownMember(team, englishValue(value));
  return m ? { value: m.id, icon: m.icon, label: nameOf(m) } : null;
}

/** The front of a card. Only the icon as long as it tells who it is: the name is shown too when
    somebody else in the list has the same icon. An unknown value has no icon and is shown as it is
    written. */
export function assignedOnCard(value: string | null | undefined, team: Team): { icon: string | null; label: string; showName: boolean } | null {
  if (!value?.trim()) return null;
  const entry = assignedEntry(value, team);
  if (!entry) return { icon: null, label: value.trim(), showName: true };
  const alike = [...team.values()].filter(m => m.icon === entry.icon).length;
  return { icon: entry.icon, label: entry.label, showName: alike > 1 };
}

/** The assignee of a new card. The setting is one for all projects: somebody who is not in this
    one becomes `code`, since the server refuses a card for somebody it does not know. */
export const assignedForNew = (value: string, team: Team) => (value === '' || team.has(value) ? value : 'code');

// Empty: nobody is set. `current` is what the card has. `chat` and `design` can be kept also when
// they are not in the list. Anything else that is not there is up to `withUnknownOption`.
export function assignedPanelOptions(team?: Team, current = '') {
  const options = [{ value: '', label: t('assigned.unassigned') }, ...assignedOptions(team)];
  const kept = assignedEntry(current, team);
  return kept && !options.some(o => o.value === kept.value) ? [...options, kept] : options;
}

// Empty: the filter is off. `onCards` are the values on the board. The ones that are not in the list
// come last, and so does `chosen`: somebody can be removed while the filter is on them.
export function assignedFilterOptions(team?: Team, onCards: Iterable<string | null | undefined> = [], chosen = '') {
  const options = [
    { value: '', label: t('filter.assignedAll') },
    ...assignedOptions(team),
    { value: ASSIGNED_NONE_FILTER, label: t('assigned.unassigned') }
  ];
  const seen = new Set(options.map(o => o.value));
  for (const text of [...onCards, chosen]) {
    const value = englishValue(text);
    if (seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: assignedEntry(value, team)?.label ?? text!.trim() });
  }
  return options;
}

// Empty: new cards get no assignee.
export function assignedDefaultOptions(team?: Team) {
  return [{ value: '', label: t('assigned.none') }, ...assignedOptions(team)];
}

// For the test that compares the values. The labels are those from when the module was
// loaded, so the app calls the functions above.
export const ASSIGNED_PANEL_OPTIONS = assignedPanelOptions();
export const ASSIGNED_FILTER_OPTIONS = assignedFilterOptions();
export const ASSIGNED_DEFAULT_OPTIONS = assignedDefaultOptions();

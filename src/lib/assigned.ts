// Who can be assigned a card. One list, from which the panel, the filter and the settings
// get theirs.
//
// The values must be the same as VALID_ASSIGNED in server/board-rules.ts. That module is
// not imported, because it would bring all the rules into the bundle.
// server/client-state-test.ts fails if the two differ.
import { DEFAULT_AGENT_NAMES } from './agents.ts';
import { englishValue } from './fieldValues.ts';
import { t } from './i18n.ts';
import { HUMAN_LABEL_KEY } from './fieldLabels.ts';

// `agent` is the id whose configured name is the label (lib/agents.ts).
export const ASSIGNED = [
  { value: 'human',    icon: 'user' },
  { value: 'code',     icon: 'bot',            agent: 'code' },
  { value: 'chat',     icon: 'message-circle', agent: 'chat' },
  { value: 'design',   icon: 'palette',        agent: 'design' }
];

export const ASSIGNED_VALUES = ASSIGNED.map(a => a.value);

// The filter's value for cards without an assignee. It is never a value on a card.
export const ASSIGNED_NONE_FILTER = 'ingen';

export function assignedOptions(names: Record<string, string> = DEFAULT_AGENT_NAMES) {
  return ASSIGNED.map(a => ({
    value: a.value,
    icon: a.icon,
    label: a.agent ? (names[a.agent] || (DEFAULT_AGENT_NAMES as Record<string, string>)[a.agent]) : t(HUMAN_LABEL_KEY),
  }));
}

// Null when the value is empty or unknown.
export function assignedEntry(value: string | null | undefined, names: Record<string, string> = DEFAULT_AGENT_NAMES) {
  if (!value) return null;
  const v = englishValue(value);
  return assignedOptions(names).find(o => o.value === v) || null;
}

// Empty: nobody is set.
export function assignedPanelOptions(names?: Record<string, string>) {
  return [{ value: '', label: t('assigned.unassigned') }, ...assignedOptions(names)];
}

// Empty: the filter is off.
export function assignedFilterOptions(names?: Record<string, string>) {
  return [
    { value: '', label: t('filter.assignedAll') },
    ...assignedOptions(names),
    { value: ASSIGNED_NONE_FILTER, label: t('assigned.unassigned') }
  ];
}

// Empty: new cards get no assignee.
export function assignedDefaultOptions(names?: Record<string, string>) {
  return [{ value: '', label: t('assigned.none') }, ...assignedOptions(names)];
}

// For the test that compares the values. The labels are those from when the module was
// loaded, so the app calls the functions above.
export const ASSIGNED_PANEL_OPTIONS = assignedPanelOptions();
export const ASSIGNED_FILTER_OPTIONS = assignedFilterOptions();
export const ASSIGNED_DEFAULT_OPTIONS = assignedDefaultOptions();

// The agent names for the components (lib/agents.ts). Board provides them; outside a board
// the default names are used.
import { createContext, useContext } from 'react';
import { DEFAULT_AGENT_NAMES } from './agents.ts';

export const AgentNamesContext: import('react').Context<Record<string, string>> = createContext(({ ...DEFAULT_AGENT_NAMES } as Record<string, string>));
export function useAgentNames() {
  return useContext(AgentNamesContext);
}

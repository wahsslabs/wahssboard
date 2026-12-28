// The people and agents for the components (lib/team.ts). Board provides them; outside a board
// there are only the built-in ones.
import { createContext, useContext } from 'react';
import { NO_NAMES, type Team } from './team.ts';

export const TeamContext = createContext<Team>(NO_NAMES);
export const useTeam = () => useContext(TeamContext);

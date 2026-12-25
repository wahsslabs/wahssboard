// What the board calls the agents: in banners, in "edited by …" and in the Assigned lists.
// The names come from the optional key `agents` in the server's config.json ({ "code":
// "Robo", … }), which GET /api/board sends as it is. It is read here, because the client is
// the only reader:
//
// - an empty, invalid or missing value gives the default name of that id;
// - an unknown id gives "an agent".
//
// The server only knows `me`, `code` (an agent that writes through the server) and
// `unknown` as the last writer, so a write from Chat or Cowork shows the name of code.
//
// No React here. The context that carries the names is in lib/useAgentNames.ts.
import { t, getLanguage } from './i18n.ts';

// `writer` in the board response. Anything but the two known values names nobody.
export type LastWriter = 'me' | 'code' | 'unknown';
export function lastWriterOf(writer: unknown): LastWriter {
  return writer === 'me' || writer === 'code' ? writer : 'unknown';
}

export const DEFAULT_AGENT_NAMES = Object.freeze({ code: 'Code', chat: 'Chat', cowork: 'Cowork', design: 'Design' });

export function normalizeAgentNames(raw: unknown) {
  const names: Record<string, string> = { ...DEFAULT_AGENT_NAMES };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return names;
  for (const [id, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) names[id] = trimmed;
  }
  return names;
}

// `capital` is for a sentence that starts with the name.
export function agentName(names: Record<string, string>, id: string | null | undefined, { capital = false }: { capital?: boolean; } = {}) {
  // `terminal` is a person who uses `wahss`, not an agent with a name.
  const name = (id && names && names[id]) || (id === 'terminal' ? t('agent.terminal') : null);
  if (name) return capital ? name.charAt(0).toUpperCase() + name.slice(1) : name;
  return capital ? t('agent.unknownCapital') : t('agent.unknown');
}

// Swedish adds an s, but not after s, x or z.
export function genitive(name: string) {
  if (getLanguage() === 'en') return `${name}’s`;
  return /[sxz]$/i.test(name) ? name : `${name}s`;
}

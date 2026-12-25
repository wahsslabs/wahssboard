import { useEffect, useState } from 'react';
import Icon from './Icon.tsx';
import { restartServer } from '../lib/api.ts';
import { t, rich } from '../lib/i18n.ts';
import { serverError } from '../lib/serverText.ts';

// The code on disk is newer than the running server (server/code-freshness.ts). An old
// server could write to the plans with old rules, so it is shown clearly.
//
// The button is only there when the server says that a restart is allowed: when its code is
// committed. Uncommitted code means that somebody is working on it, and a restart would put
// half-finished code to work on the user's plans.

const RESTART_TIMEOUT_MS = 30_000;

// `server` from GET /api/board.
export default function StaleServerBanner({ server }: { server: any }) {
  // null, { fromBoot, key } while the restart is awaited, or { error, key, timeout } when
  // it has failed. An error only applies to the state it came from (`key`): if the code
  // becomes uncommitted in the meantime, the banner must show that and not an old error
  // that asks for a restart by hand. `cooldown`, a restart that has been ordered, counts as
  // allowed: the key would otherwise change at once and the error never be shown.
  const [restart, setRestart] = useState<{ fromBoot?: number; key: string; error?: string; timeout?: boolean } | null>(null);
  const bootedAtMs = server?.bootedAtMs;
  const r = server?.restart;
  const committed = !!(r?.allowed || r?.reason === 'cooldown');
  const key = `${bootedAtMs}:${committed ? 'committed' : (r?.reason ?? 'unknown')}`;
  const pending = !!(restart && 'fromBoot' in restart);

  // A new process has a new bootedAtMs.
  useEffect(() => {
    setRestart(prev => (prev && 'fromBoot' in prev && prev.fromBoot !== bootedAtMs ? null : prev));
  }, [bootedAtMs]);

  // Removed and not only hidden, otherwise it would come back with the old state.
  useEffect(() => {
    setRestart(prev => (prev?.error && prev.key !== key ? null : prev));
  }, [key]);

  // With the key from the click, not the current one: if the state has changed, the error
  // no longer applies.
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      setRestart(prev => (prev === restart ? { error: t('server.noRestartSeen'), key: restart!.key, timeout: true } : prev));
    }, RESTART_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [restart, pending]);

  if (!server?.stale) return null;

  // The fallback is for an older server.
  const restartCommand: string = server.restartCommand ?? 'wahss start';

  function restartNow() {
    const clickKey = key;
    setRestart({ fromBoot: bootedAtMs, key: clickKey });
    restartServer().catch(e => setRestart({ error: e.message, key: clickKey, timeout: false }));
  }

  const error = restart?.error && restart.key === key ? restart : null;
  const command = (
    <code className="font-mono font-normal text-[11px] px-[5px] py-px rounded-sm bg-[color-mix(in_srgb,var(--ink)_8%,transparent)]">{restartCommand}</code>
  );
  // Follows the server and not the text of the banner: after a failure it can be tried
  // again.
  const button = r?.allowed && !pending ? (
    <button
      type="button"
      onClick={restartNow}
      data-fidelity="server-restart-button"
      className="banner-btn ml-auto"
    >
      {error ? t('common.retry') : t('server.restartNow')}
    </button>
  ) : null;
  let body;
  if (pending) {
    body = t('server.restarting');
  } else if (error?.timeout) {
    // The restart was accepted but no new process was seen, and the code is still
    // committed: then a restart by hand is safe.
    body = rich('server.timeout', { command });
  } else if (error) {
    body = t('server.failed', { error: error.error! });
  } else if (committed) {
    body = t('server.committed');
  } else if (r?.reason === 'uncommitted') {
    body = t('server.uncommitted');
  } else if (r?.reason === 'git-unknown') {
    body = t('server.gitUnknown');
  } else {
    // A server that does not say whether it can restart itself.
    body = rich('server.manual', { command });
  }

  return (
    <div
      role="alert"
      data-fidelity="server-stale-banner"
      title={serverError(r) || undefined}
      className="shrink-0 box-border min-h-10 px-4 py-1.5 text-[12px] leading-[1.4] font-medium text-(--ink) border-b flex items-center gap-2.5 bg-[color-mix(in_srgb,var(--prio-medium)_16%,var(--surface))] border-[color-mix(in_srgb,var(--prio-medium)_48%,transparent)]"
    >
      <Icon name="alert-triangle" size={13} className="shrink-0 text-(--prio-medium)" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{body}</span>
      {button}
    </div>
  );
}

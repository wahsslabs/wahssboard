// Only GET /api/board carries `server` (is the running code up to date), `repair` (ids to
// repair), `queue` (waiting agent writes) and `agents`. The answers from the WRITE
// endpoints do not, so setting the board to such an answer would hide the banners at every
// move of a card. The previous values are therefore kept. They can be out of date until the
// next poll in Board.tsx, which updates them whatever the mtime is.
export function mergeWriteResponse(prev: any, response: any) {
  if (!response) return response;
  return {
    ...response,
    server: response.server ?? prev?.server,
    repair: response.repair ?? prev?.repair,
    queue: response.queue ?? prev?.queue,
    // null is a valid value here (nothing configured), so `in` and not `??`.
    agents: 'agents' in response ? response.agents : prev?.agents,
  };
}

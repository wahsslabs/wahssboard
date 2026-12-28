// Only GET /api/board carries `server` (is the running code up to date), `repair` (ids to
// repair), `queue` (waiting agent writes) and `team` (the names). Setting the board to the answer from a
// WRITE endpoint would hide the banners and the names at every move of a card, so the previous values
// are kept. They can be out of date until the next poll in Board.tsx, which updates them whatever the
// mtime is.
export function mergeWriteResponse(prev: any, response: any) {
  if (!response) return response;
  return {
    ...response,
    server: response.server ?? prev?.server,
    repair: response.repair ?? prev?.repair,
    queue: response.queue ?? prev?.queue,
    team: response.team ?? prev?.team,
  };
}

// What can change without PLAN.md changing, from a poll. With `ownNames` a name was changed here while
// the answer was on its way, and its list can be the old one. A list that is the same stays the same
// object, or every card would be drawn again at every poll.
export function mergePoll(prev: any, fresh: any, { ownNames = false }: { ownNames?: boolean } = {}) {
  if (!prev) return prev;
  const same = ownNames || !fresh.team || JSON.stringify(fresh.team) === JSON.stringify(prev.team);
  return { ...prev, server: fresh.server ?? prev.server, repair: fresh.repair ?? prev.repair, queue: fresh.queue ?? prev.queue, team: same ? prev.team : fresh.team };
}

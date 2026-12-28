// Only GET /api/board carries `server` (is the running code up to date), `repair` (ids to
// repair) and `queue` (waiting agent writes), and of the answers from the WRITE endpoints
// only the one from a change of the names has `team`. Setting the board to such an answer would
// hide the banners and the names at every move of a card, so the previous values are kept. They can
// be out of date until the next poll in Board.tsx, which updates the first three whatever the mtime is.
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

// Is the Content-Type of the request application/json? This is the CSRF check: a
// web page on another site can send a POST without a preflight only when the type
// is a simple one (text/plain, a form) or missing. JSON needs a preflight, and the
// server never answers one with CORS headers. The header is read, not the body: the
// browser decides on the type, and a client can set it without sending a body.
export function isJsonContentType(contentType: unknown) {
  return String(contentType || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

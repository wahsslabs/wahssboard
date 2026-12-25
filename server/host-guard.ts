// The check against DNS rebinding. A web page whose name changes address to
// 127.0.0.1 gets the same origin as the server and could read and write without a
// preflight, but the browser still sends the page's OWN name in Host. The server
// therefore answers only when Host is loopback or a Tailscale name. Tailscale serve
// keeps the client's Host, and nobody else can point a *.ts.net name at 127.0.0.1,
// since Tailscale owns the zone.
//
// The port is not checked: such a page can never get the name localhost or
// 127.0.0.1, so the port would not protect anything.
//
// Read only the RAW Host header, with a strict pattern. new URL() reads
// `evil.com@localhost:5004` as localhost, and req.hostname reads X-Forwarded-Host
// if `trust proxy` is on in Express, a header that the page can set freely after
// the rebinding. Never turn on trust proxy.
const HOST_RE = /^([a-z0-9][a-z0-9.-]*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const TAILNET_SUFFIX = '.ts.net';

export function isAllowedHost(hostHeader: unknown) {
  const name = hostNameOf(hostHeader);
  if (name === null) return false;
  return LOOPBACK.has(name) || name.endsWith(TAILNET_SUFFIX);
}

// The name in a raw Host header, in lower case and without the port, or null when
// the header does not follow the pattern. The only place that reads Host: the
// remote server (bin/lib/remote-auth.ts) uses it too. The SDK's validateHostHeader
// uses new URL() and accepts `evil.com@name`.
export function hostNameOf(hostHeader: unknown): string | null {
  const m = HOST_RE.exec(String(hostHeader || '').toLowerCase());
  return m ? m[1] : null;
}

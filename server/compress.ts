// Compresses the answers that go out over a network. The board of a big project is about a megabyte
// of JSON, and on a phone almost all of the waiting was for the bytes.
//
// The server only listens on this computer, so a client on another one comes through a proxy
// (Tailscale), which adds X-Forwarded-For. Without that header the client is here: the CLI, the MCP
// server or a browser. For them compressing only takes time, and they get the answer as it is.
//
// It sits between Express and the connection: Express has then set the status, the ETag and the
// headers as always, so a 304 is still a 304 and nothing else needs to know. The ETags of Express
// are weak, which means "the same content", so the same one is right for every encoding.
//
// The answer is compressed in one go and not in the background: after `res.json()` the answer
// has been sent, as the code around it takes for granted (`res.headersSent`). A megabyte takes some
// ten milliseconds at these levels. The highest ones take most of a second, for a little less.
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';

/** Less than this fits in one packet anyway. */
export const SMALLEST = 1400;

// Fonts and PNG are compressed already.
const TEXT = /^(?:text\/|application\/(?:json|javascript|manifest\+json)|image\/svg\+xml)/;

const brotli = (body: Buffer) => brotliCompressSync(body, {
  params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: body.length },
});
const gzip = (body: Buffer) => gzipSync(body, { level: 6 });

export function compress(req: Request, res: Response, next: NextFunction) {
  if (!req.headers['x-forwarded-for']) return next();
  // A cache on the way must not give a compressed answer to somebody who cannot read it.
  res.vary('Accept-Encoding');
  // br first whatever order the client has: every browser takes both, and it is smaller.
  const encoding = req.acceptsEncodings('br') || req.acceptsEncodings('gzip');
  if (!encoding || req.method === 'HEAD') return next();

  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => Response;
  let held: Buffer[] | null = null;
  // Without a Content-Length it is a stream, and nobody knows when the next part comes.
  const holds = () => held !== null || (!res.headersSent && res.statusCode !== 206 && !res.hasHeader('Content-Encoding')
    && Number(res.getHeader('Content-Length')) >= SMALLEST && TEXT.test(String(res.getHeader('Content-Type'))));
  const hold = (chunk: unknown, charset: unknown) => {
    held ??= [];
    if (typeof chunk === 'string') held.push(Buffer.from(chunk, typeof charset === 'string' ? charset as BufferEncoding : 'utf8'));
    else if (chunk instanceof Uint8Array) held.push(Buffer.from(chunk));
  };

  res.write = ((chunk: unknown, charset?: unknown, done?: unknown) => {
    if (!holds()) return write(chunk, charset, done);
    hold(chunk, charset);
    const cb = typeof charset === 'function' ? charset : done;
    if (typeof cb === 'function') process.nextTick(cb as () => void);
    return true;
  }) as typeof res.write;
  res.end = ((chunk?: unknown, charset?: unknown, done?: unknown) => {
    // A 304 has no body, and an answer with only headers has none either.
    if (held === null && (chunk === undefined || chunk === '' || typeof chunk === 'function' || !holds())) return end(chunk, charset, done);
    if (typeof chunk !== 'function') hold(chunk, charset);
    const body = (encoding === 'br' ? brotli : gzip)(Buffer.concat(held!));
    res.set({ 'Content-Encoding': encoding, 'Content-Length': String(body.length) });
    // A part of the file is a part of the uncompressed one.
    res.removeHeader('Accept-Ranges');
    return end(body, [chunk, charset, done].find(a => typeof a === 'function'));
  }) as typeof res.end;
  next();
}

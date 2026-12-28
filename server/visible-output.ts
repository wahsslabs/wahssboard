// Everything that a program of ours prints goes through here: `wahss`, the server's log and the MCP
// servers. Import it for its effect, before anything is printed.
//
// Titles, names and text come from a PLAN.md that somebody else may have written. Printed raw, an
// escape sequence in a title could clear the terminal, change its title or hide a line, and a mark
// that turns the direction of the text could make a line look like another. So the streams
// themselves are changed, and a new line of output cannot forget it.
//
// A control character is written as \u001b. That is also how JSON writes it, so the output of
// --json and the messages of the MCP protocol mean exactly the same as before. It is done to a pipe
// and a file too: what `wahss list | head` prints ends up in a terminal as well.

import { Console } from 'node:console';
import { StringDecoder } from 'node:string_decoder';

// All control characters except tab and line break (the C0 set, DELETE and the C1 set), and those
// that Unicode has for the direction of text.
const CONTROL = String.raw`(?![\t\n])[\p{Cc}\p{Bidi_Control}]`;
const CONTROL_RE = new RegExp(CONTROL, 'gu');

export const visible = (text: string) => text.replace(CONTROL_RE, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
export const hasControl = (text: string) => new RegExp(CONTROL, 'u').test(text);

// Encodings where the text stands for bytes: `1b` is an escape character in hex.
const BYTES = ['hex', 'base64', 'base64url'];

/**
 * Changes the stream, so that what is written to it is visible. The rest is as before: the encoding,
 * the callback, and the answer that says whether to wait for `drain`. Returns what writes the bytes
 * that are left of a character that never became whole.
 */
export function makeVisible(stream: NodeJS.WritableStream): () => void {
  type Done = (error?: Error | null) => void;
  const write = stream.write.bind(stream) as (text: string, encoding?: BufferEncoding, done?: Done) => boolean;
  const end = stream.end.bind(stream);
  // A character can be cut in two between one write and the next.
  const decoder = new StringDecoder('utf8');
  const changed = (chunk: string | Uint8Array, encoding?: BufferEncoding | Done, done?: Done): boolean => {
    if (typeof encoding === 'function') return changed(chunk, undefined, encoding);
    if (typeof chunk !== 'string') return write(visible(decoder.write(Buffer.from(chunk))), 'utf8', done);
    if (encoding && BYTES.includes(encoding)) return changed(Buffer.from(chunk, encoding), undefined, done);
    // As the encoding writes it: latin1 only keeps the last byte, which can be a control character.
    const text = encoding ? Buffer.from(chunk, encoding).toString(encoding) : chunk;
    return write(visible(decoder.end() + text), encoding, done);
  };
  const flush = () => { const left = decoder.end(); if (left) write(left); };
  stream.write = changed as typeof stream.write;
  stream.end = ((chunk?: string | Uint8Array | Done | null, encoding?: BufferEncoding | Done, done?: Done) => {
    if (typeof chunk === 'function') { flush(); return end(chunk); }
    if (chunk !== undefined && chunk !== null) changed(chunk, typeof encoding === 'function' ? undefined : encoding);
    flush();
    return end(typeof encoding === 'function' ? encoding : done);
  }) as typeof stream.end;
  return flush;
}

for (const stream of [process.stdout, process.stderr]) process.on('exit', makeVisible(stream));
// In a terminal, console adds colours of its own to an error or an object, and they would be
// written out too.
globalThis.console = new Console({ stdout: process.stdout, stderr: process.stderr, colorMode: false });

import { createHmac, timingSafeEqual } from 'node:crypto';

import { ValidationError, WebhookSignatureError } from './errors.js';
import { EVENT_TYPES } from './types.js';
import type { Event, EventType } from './types.js';

/** Header names of a webhook delivery. */
export const SIGNATURE_HEADER = 'Purpleume-Signature';
export const EVENT_ID_HEADER = 'Purpleume-Event-Id';

/** How old (or how far in the future) a signature timestamp may be, in seconds. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

// Cap on v1 values examined, so a hostile header cannot make verification do
// unbounded HMAC comparisons. A rotation produces two.
const MAX_SIGNATURES = 8;
const MAX_INT64 = 9223372036854775807n;

export interface VerifyWebhookOptions {
  /** Accepted age of the signature in either direction, in seconds. Default 300; 0 or less also means the default. */
  toleranceSeconds?: number | undefined;
  /** Time to verify at (a Date, or Unix seconds). Default: now. For tests. */
  now?: Date | number | undefined;
}

/** The raw request body: bytes as received, or the exact text. */
export type RawBody = string | Uint8Array;

function toBytes(rawBody: RawBody): Buffer {
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8');
  if (rawBody instanceof Uint8Array) return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  // The classic mistake: a JSON body parser ran first. Re-encoding the object
  // never reproduces the signed bytes, so fail with an explanation.
  throw new TypeError(
    'verifyWebhook needs the raw request body (a Buffer, Uint8Array or string), not a parsed object. ' +
      'Read the body before any JSON parser touches it.',
  );
}

function mac(secret: string, timestamp: string, body: Buffer): Buffer {
  // The key is the whole secret string as shown ("whsec_..."); no decoding.
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${timestamp}.`).update(body).digest();
}

function unixSeconds(now: Date | number | undefined): number {
  if (now === undefined || now === null) return Date.now() / 1000;
  const s = now instanceof Date ? now.getTime() / 1000 : now;
  if (typeof s !== 'number' || !Number.isFinite(s)) throw new ValidationError('now', 'must be a Date or Unix seconds');
  return s;
}

/**
 * Returns the `Purpleume-Signature` header value for `body` at `timestamp`
 * (a Date, or Unix seconds), with one `v1` per secret. It is what the server
 * sends; use it to test your own receiver.
 */
export function signWebhook(rawBody: RawBody, secrets: string | readonly string[], timestamp: Date | number): string {
  const body = toBytes(rawBody);
  const t = String(Math.floor(unixSeconds(timestamp)));
  let header = `t=${t}`;
  for (const secret of typeof secrets === 'string' ? [secrets] : secrets) {
    header += `,v1=${mac(secret, t, body).toString('hex')}`;
  }
  return header;
}

/**
 * Checks a `Purpleume-Signature` header against the raw request body and
 * throws a {@link WebhookSignatureError} if the delivery must not be
 * trusted. Any matching `v1` is accepted (two are sent while a secret
 * rotation overlaps).
 */
export function verifyWebhookSignature(
  rawBody: RawBody,
  signatureHeader: string | readonly string[] | null | undefined,
  secret: string,
  options: VerifyWebhookOptions = {},
): void {
  if (typeof secret !== 'string' || secret === '') {
    // An empty key would still "verify" a signature made with an empty key,
    // so a missing environment variable must fail loudly.
    throw new ValidationError('secret', 'the webhook signing secret is empty');
  }
  const body = toBytes(rawBody);
  let tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (typeof tolerance !== 'number' || Number.isNaN(tolerance)) throw new ValidationError('toleranceSeconds', 'must be a number');
  // Like the server and the Go and Python SDKs, 0 or less means the default.
  if (tolerance <= 0) tolerance = DEFAULT_TOLERANCE_SECONDS;
  const now = unixSeconds(options.now);

  let header: string;
  if (typeof signatureHeader === 'string') header = signatureHeader;
  else if (Array.isArray(signatureHeader) && signatureHeader.length === 1 && typeof signatureHeader[0] === 'string') header = signatureHeader[0];
  else throw new WebhookSignatureError('format', 'The Purpleume-Signature header is missing or sent more than once.');

  const format = () => new WebhookSignatureError('format', 'The Purpleume-Signature header is malformed.');
  let timestamp: bigint | undefined;
  const signatures: Buffer[] = [];
  for (const part of header.split(',')) {
    const item = part.trim();
    const eq = item.indexOf('=');
    if (eq < 0) throw format();
    const key = item.slice(0, eq);
    const value = item.slice(eq + 1);
    if (key === 't') {
      if (timestamp !== undefined || !/^[+-]?[0-9]{1,19}$/.test(value)) throw format();
      timestamp = BigInt(value);
      if (timestamp > MAX_INT64 || timestamp < -MAX_INT64 - 1n) throw format();
    } else if (key === 'v1') {
      if (!/^(?:[0-9a-fA-F]{2}){32}$/.test(value)) throw format();
      if (signatures.length < MAX_SIGNATURES) signatures.push(Buffer.from(value, 'hex'));
    }
    // Unknown keys (a future v2) are ignored so old receivers keep working.
  }
  if (timestamp === undefined || signatures.length === 0) throw format();

  // The signed text uses the canonical decimal form of t, like the server.
  const want = mac(secret, timestamp.toString(), body);
  let matched = false;
  for (const candidate of signatures) {
    // No early exit: compare every candidate in constant time.
    if (timingSafeEqual(candidate, want)) matched = true;
  }
  if (!matched) throw new WebhookSignatureError('mismatch', 'No signature in the Purpleume-Signature header matches the body.');
  // Checked after the MAC, so a sender without the secret learns nothing about our clock.
  const age = now - Number(timestamp);
  if (age > tolerance || age < -tolerance) {
    throw new WebhookSignatureError('expired', 'The signature timestamp is outside the tolerance window.');
  }
}

/**
 * Verifies a webhook delivery and returns the event.
 *
 * @param rawBody the request body exactly as received (not re-encoded JSON)
 * @param signatureHeader the `Purpleume-Signature` header
 * @param secret the endpoint's signing secret (`whsec_...`)
 * @throws WebhookSignatureError when the delivery must not be trusted
 *
 * Deliveries may repeat: de-duplicate on `event.id`. An event type this
 * version of the SDK does not know is returned as is; keep a default branch.
 */
export function verifyWebhook(
  rawBody: RawBody,
  signatureHeader: string | readonly string[] | null | undefined,
  secret: string,
  options: VerifyWebhookOptions = {},
): Event {
  verifyWebhookSignature(rawBody, signatureHeader, secret, options);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(toBytes(rawBody)));
  } catch {
    parsed = undefined;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    typeof (parsed as { id?: unknown }).id !== 'string' ||
    typeof (parsed as { type?: unknown }).type !== 'string' ||
    (parsed as { id: string }).id === '' ||
    (parsed as { type: string }).type === ''
  ) {
    throw new WebhookSignatureError('payload', 'The signature is valid but the body is not a purpleUMe event.');
  }
  return parsed as Event;
}

/** Headers as Node's `http` gives them, as a plain object, or as a Fetch `Headers`. */
export type HeadersLike = { get(name: string): string | null } | Readonly<Record<string, string | readonly string[] | undefined>>;

function headerValue(headers: HeadersLike, name: string): string | readonly string[] | undefined {
  if (headers === null || typeof headers !== 'object') return undefined;
  const get = (headers as { get?: unknown }).get;
  if (typeof get === 'function') return (get.call(headers, name) as string | null) ?? undefined;
  const lower = name.toLowerCase();
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  if (record[lower] !== undefined) return record[lower];
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === lower) return record[key];
  }
  return undefined;
}

/**
 * Framework helper: verifies a delivery given the raw body and the request
 * headers (`req.headers` of Node's `http`, Express or Fastify, or a Fetch
 * `Headers` object as in Next.js route handlers).
 */
export function verifyWebhookRequest(rawBody: RawBody, headers: HeadersLike, secret: string, options: VerifyWebhookOptions = {}): Event {
  return verifyWebhook(rawBody, headerValue(headers, SIGNATURE_HEADER), secret, options);
}

/** Thrown by {@link readRawBody} when the body exceeds the limit. Answer 413. */
export class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`request body is larger than ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Reads a request stream (an `http.IncomingMessage`, or any async iterable
 * of chunks) into one Buffer, refusing bodies above `maxBytes` (default 1 MiB).
 */
export async function readRawBody(stream: AsyncIterable<Uint8Array | string>, maxBytes: number = 1 << 20): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    size += buf.length;
    if (size > maxBytes) throw new BodyTooLargeError(maxBytes);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, size);
}

/** Reports whether `type` is an event type this version of the SDK knows. */
export function isKnownEventType(type: unknown): type is EventType {
  return typeof type === 'string' && (EVENT_TYPES as readonly string[]).includes(type);
}

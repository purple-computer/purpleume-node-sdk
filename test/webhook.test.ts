import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  BodyTooLargeError,
  DEFAULT_TOLERANCE_SECONDS,
  SIGNATURE_HEADER,
  ValidationError,
  WebhookSignatureError,
  isKnownEventType,
  readRawBody,
  signWebhook,
  verifyWebhook,
  verifyWebhookRequest,
  verifyWebhookSignature,
} from '../src/index.js';
import type { WebhookSignatureFailure } from '../src/index.js';
import { readJson, testdata } from './helpers.js';

interface SignatureVectors {
  headerName: string;
  toleranceSeconds: number;
  vectors: Array<{ name: string; secrets: string[]; timestamp: number; body: string; header: string }>;
  invalid: Array<{ name: string; secret: string; timestamp: number; verifyAt?: number; body: string; header: string; error: WebhookSignatureFailure }>;
}

const file = readJson<SignatureVectors>(testdata('signature_vectors.json'));

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSwXz0oG5uT1vE';
const OLD_SECRET = 'whsec_dGhpcy1pcy1hLXRlc3Qtb25seS1zZWNyZXQtMDAwMDE';
const T = 1763164800;

function failure(fn: () => unknown): WebhookSignatureFailure | 'no error' | 'other error' {
  try {
    fn();
  } catch (e) {
    return e instanceof WebhookSignatureError ? e.reason : 'other error';
  }
  return 'no error';
}

const envelope = (type: string, region: string | null, data: unknown): string =>
  JSON.stringify({ id: 'evt_01JCM4T8Z2Q0V7N3K5R9XB6DYE', type, created: T, region, project: 'prj_01JCM4T8Z2Q0V7N3K5R9XB6DYE', apiVersion: '2026-11-15', data });

describe('signature vectors of the main implementation (internal/webhook)', () => {
  it('agrees on the header name and the tolerance', () => {
    expect(SIGNATURE_HEADER).toBe(file.headerName);
    expect(DEFAULT_TOLERANCE_SECONDS).toBe(file.toleranceSeconds);
    expect(file.vectors.length).toBeGreaterThanOrEqual(5);
    expect(file.invalid.length).toBeGreaterThanOrEqual(7);
  });

  for (const v of file.vectors) {
    it(`valid: ${v.name}`, () => {
      expect(signWebhook(v.body, v.secrets, v.timestamp)).toBe(v.header);
      for (const secret of v.secrets) {
        // As text, as a Buffer, and as a view into a larger buffer.
        const bytes = Buffer.from(v.body, 'utf8');
        const padded = Buffer.concat([Buffer.from('xx'), bytes, Buffer.from('yy')]);
        const view = new Uint8Array(padded.buffer, padded.byteOffset + 2, bytes.length);
        for (const body of [v.body, bytes, view]) {
          expect(() => verifyWebhookSignature(body, v.header, secret, { now: v.timestamp })).not.toThrow();
        }
        // The edges of the window are inside it.
        expect(() => verifyWebhookSignature(v.body, v.header, secret, { now: v.timestamp + 300 })).not.toThrow();
        expect(() => verifyWebhookSignature(v.body, v.header, secret, { now: new Date((v.timestamp - 300) * 1000) })).not.toThrow();
      }
    });
  }

  for (const v of file.invalid) {
    it(`invalid: ${v.name}`, () => {
      const options = { now: v.verifyAt ?? v.timestamp };
      expect(failure(() => verifyWebhookSignature(v.body, v.header, v.secret, options))).toBe(v.error);
      expect(failure(() => verifyWebhook(Buffer.from(v.body, 'utf8'), v.header, v.secret, options))).toBe(v.error);
    });
  }
});

describe('verifyWebhook', () => {
  const body = envelope('webhook.test', null, { message: 'hi' });
  const good = signWebhook(body, SECRET, T);
  const v1 = good.slice(good.indexOf('v1='));
  const zeros = `v1=${'0'.repeat(64)}`;

  it('returns the parsed event', () => {
    const event = verifyWebhook(body, good, SECRET, { now: T });
    expect(event).toEqual(JSON.parse(body));
    expect(event.type).toBe('webhook.test');
    expect(event.region).toBeNull();
  });

  const forms: Array<[string, string | string[] | null | undefined, WebhookSignatureFailure | 'no error']> = [
    ['canonical', good, 'no error'],
    ['spaces after commas', good.replaceAll(',', ', '), 'no error'],
    ['v1 first', `${v1},t=${T}`, 'no error'],
    ['unknown scheme ignored', `${good},v2=abc`, 'no error'],
    ['a wrong v1 before the right one', `t=${T},${zeros},${v1}`, 'no error'],
    ['uppercase hex digits', `t=${T},v1=${v1.slice(3).toUpperCase()}`, 'no error'],
    ['header as a one-element array', [good], 'no error'],
    ['timestamp with a plus sign', `t=+${T},${v1}`, 'no error'],
    ['timestamp with leading zeros', `t=00${T},${v1}`, 'no error'],
    ['missing header', undefined, 'format'],
    ['null header', null, 'format'],
    ['header sent twice', [good, good], 'format'],
    ['empty', '', 'format'],
    ['garbage', 'hello', 'format'],
    ['two timestamps', `${good},t=${T}`, 'format'],
    ['timestamp not a number', `t=abc,${v1}`, 'format'],
    ['timestamp fractional', `t=${T}.5,${v1}`, 'format'],
    ['timestamp beyond int64', `t=99999999999999999999,${v1}`, 'format'],
    ['v1 not hex', `t=${T},v1=zz`, 'format'],
    ['v1 too short', `t=${T},v1=abcd`, 'format'],
    ['uppercase key', `t=${T},V1=${v1.slice(3)}`, 'format'],
    ['only an unknown scheme', `t=${T},v2=abc`, 'format'],
    ['only a wrong v1', `t=${T},${zeros}`, 'mismatch'],
    ['the right v1 as the ninth candidate', `t=${T}${`,${zeros}`.repeat(8)},${v1}`, 'mismatch'],
  ];
  for (const [name, header, want] of forms) {
    it(`header form: ${name}`, () => {
      expect(failure(() => verifyWebhook(body, header, SECRET, { now: T }))).toBe(want);
    });
  }

  it('honours toleranceSeconds in both directions and defaults to the real clock', () => {
    expect(failure(() => verifyWebhook(body, good, SECRET, { now: T + 11, toleranceSeconds: 10 }))).toBe('expired');
    expect(failure(() => verifyWebhook(body, good, SECRET, { now: T - 11, toleranceSeconds: 10 }))).toBe('expired');
    expect(failure(() => verifyWebhook(body, good, SECRET, { now: T - 10, toleranceSeconds: 10 }))).toBe('no error');
    // No `now`: a 2025 timestamp is stale today, a fresh one is not.
    expect(failure(() => verifyWebhook(body, good, SECRET))).toBe('expired');
    expect(failure(() => verifyWebhook(body, signWebhook(body, SECRET, new Date()), SECRET))).toBe('no error');
    // 0 or less means the default of 300 seconds (like the server, Go and Python).
    expect(failure(() => verifyWebhook(body, good, SECRET, { now: T + 300, toleranceSeconds: 0 }))).toBe('no error');
    expect(failure(() => verifyWebhook(body, good, SECRET, { now: T + 301, toleranceSeconds: -5 }))).toBe('expired');
    expect(() => verifyWebhook(body, good, SECRET, { toleranceSeconds: Number.NaN })).toThrow(ValidationError);
  });

  it('checks the signature before the timestamp', () => {
    // A stale header with a wrong signature reports the mismatch, so a
    // sender without the secret cannot probe the receiver's clock.
    expect(failure(() => verifyWebhook(body, `t=${T},${zeros}`, SECRET, { now: T + 100000 }))).toBe('mismatch');
  });

  it('accepts either secret during a rotation', () => {
    const header = signWebhook(body, [SECRET, OLD_SECRET], T);
    expect(header.split('v1=').length - 1).toBe(2);
    expect(failure(() => verifyWebhook(body, header, SECRET, { now: T }))).toBe('no error');
    expect(failure(() => verifyWebhook(body, header, OLD_SECRET, { now: T }))).toBe('no error');
    expect(failure(() => verifyWebhook(body, header, 'whsec_other', { now: T }))).toBe('mismatch');
  });

  it('never verifies with an empty secret', () => {
    const forged = signWebhook(body, '', T);
    expect(() => verifyWebhook(body, forged, '', { now: T })).toThrow(ValidationError);
    expect(() => verifyWebhook(body, forged, undefined as unknown as string, { now: T })).toThrow(ValidationError);
  });

  it('explains the parsed-body mistake', () => {
    expect(() => verifyWebhook(JSON.parse(body) as unknown as string, good, SECRET, { now: T })).toThrow(/raw request body/);
  });

  it('rejects a well-signed body that is not an event', () => {
    for (const junk of ['', '[]', 'null', '{"type":"webhook.test"}', '{"id":"evt_1"}', 'not json']) {
      expect(failure(() => verifyWebhook(junk, signWebhook(junk, SECRET, T), SECRET, { now: T })), junk).toBe('payload');
    }
    const invalidUtf8 = Buffer.concat([Buffer.from('{"id":"evt_1","type":"webhook.test","x":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    expect(failure(() => verifyWebhook(invalidUtf8, signWebhook(invalidUtf8, SECRET, T), SECRET, { now: T }))).toBe('payload');
  });

  it('returns an event type it does not know as is', () => {
    const future = envelope('recording.finished', 'sjc', { x: 1 });
    const event = verifyWebhook(future, signWebhook(future, SECRET, T), SECRET, { now: T });
    expect(isKnownEventType(event.type)).toBe(false);
    expect(isKnownEventType('room.started')).toBe(true);
    expect((event as { data: unknown }).data).toEqual({ x: 1 });
  });

  it('is byte-exact: re-encoded JSON does not verify', () => {
    const spaced = `${body} `;
    expect(failure(() => verifyWebhook(spaced, good, SECRET, { now: T }))).toBe('mismatch');
    const nonAscii = file.vectors.find((v) => v.name.startsWith('non-ASCII'));
    expect(nonAscii).toBeDefined();
    if (nonAscii) {
      const event = verifyWebhook(Buffer.from(nonAscii.body, 'utf8'), nonAscii.header, nonAscii.secrets[0] ?? '', { now: nonAscii.timestamp });
      expect(event.type).toBe('participant.joined');
      // latin1 bytes of the same text are a different body.
      expect(failure(() => verifyWebhook(Buffer.from(nonAscii.body, 'latin1'), nonAscii.header, nonAscii.secrets[0] ?? '', { now: nonAscii.timestamp }))).toBe('mismatch');
    }
  });
});

describe('framework helpers', () => {
  const body = envelope('room.started', 'sjc', { room: { name: 'standup', sid: 'rm_1' } });
  const header = signWebhook(body, SECRET, T);

  it('verifyWebhookRequest finds the header in Node, plain and Fetch headers', () => {
    const raw = Buffer.from(body, 'utf8');
    // Node's http lower-cases header names.
    expect(verifyWebhookRequest(raw, { 'purpleume-signature': header, 'content-type': 'application/json' }, SECRET, { now: T }).id).toMatch(/^evt_/);
    expect(verifyWebhookRequest(raw, { 'Purpleume-Signature': header }, SECRET, { now: T }).type).toBe('room.started');
    expect(verifyWebhookRequest(raw, new Headers({ 'Purpleume-Signature': header }), SECRET, { now: T }).type).toBe('room.started');
    expect(failure(() => verifyWebhookRequest(raw, {}, SECRET, { now: T }))).toBe('format');
    expect(failure(() => verifyWebhookRequest(raw, new Headers(), SECRET, { now: T }))).toBe('format');
    expect(failure(() => verifyWebhookRequest(raw, { 'purpleume-signature': [header, header] }, SECRET, { now: T }))).toBe('format');
  });

  it('readRawBody collects a stream and enforces the limit', async () => {
    const raw = await readRawBody(Readable.from([Buffer.from(body.slice(0, 10)), Buffer.from(body.slice(10))]));
    expect(raw.toString('utf8')).toBe(body);
    expect(verifyWebhookRequest(raw, { 'purpleume-signature': header }, SECRET, { now: T }).type).toBe('room.started');
    expect((await readRawBody(Readable.from(['text ', 'chunks']))).toString()).toBe('text chunks');
    expect((await readRawBody(Readable.from([]))).length).toBe(0);
    await expect(readRawBody(Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), 1000)).rejects.toBeInstanceOf(BodyTooLargeError);
  });
});

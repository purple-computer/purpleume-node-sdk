import { API_ERROR_CODES } from './types.js';
import type { ApiErrorCode } from './types.js';

/** Base class of every error this SDK throws. `code` is machine-readable. */
export class PurpleumeError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** An error response of the REST API. */
export class ApiError extends PurpleumeError {
  /**
   * Stable error code of the API. `unknown` when the response carried no
   * error envelope (a proxy answered) and the status maps to no code.
   * `invalid_response` when the SDK could not read the response: a 2xx that
   * is not JSON, or a body larger than 16 MiB (`status` is the response's).
   */
  declare readonly code: ApiErrorCode | 'unknown' | 'invalid_response' | (string & {});
  /** HTTP status. */
  readonly status: number;
  /** Identifies the request in purpleUMe's logs; quote it to support. */
  readonly requestId: string | undefined;
  /** Seconds the server asked to wait (429, sometimes 503). */
  readonly retryAfter: number | undefined;

  constructor(init: {
    code: string;
    message: string;
    status: number;
    requestId?: string | undefined;
    retryAfter?: number | undefined;
    cause?: unknown;
  }) {
    super(init.code, init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.status = init.status;
    this.requestId = init.requestId;
    this.retryAfter = init.retryAfter;
  }
}

/**
 * Whether `code` is one of the documented REST codes. An `ApiError` keeps a
 * code this version does not know as sent; switch on the known ones and fall
 * back to `status` for the rest.
 */
export function isKnownApiErrorCode(code: unknown): code is ApiErrorCode {
  return typeof code === 'string' && (API_ERROR_CODES as readonly string[]).includes(code);
}

/** The request did not get a response: network failure, timeout, or abort. */
export class ConnectionError extends PurpleumeError {
  /** `invalid_response` is no longer used: an unreadable response is an {@link ApiError} with that code. */
  declare readonly code: 'network_error' | 'timeout' | 'aborted' | 'invalid_response';
}

/** An input the SDK rejected before doing anything. */
export class ValidationError extends PurpleumeError {
  /** The offending option, for example `room` or `grants.sources`. */
  readonly field: string;

  constructor(field: string, message: string) {
    super('invalid_request', `${field}: ${message}`);
    this.field = field;
  }
}

export type WebhookSignatureFailure = 'format' | 'mismatch' | 'expired' | 'payload';

/**
 * A webhook delivery that must not be trusted. `reason`:
 * - `format`: the signature header is missing or malformed,
 * - `mismatch`: no `v1` value matches the body and secret,
 * - `expired`: the timestamp is outside the tolerance window,
 * - `payload`: the signature is good but the body is not an event.
 */
export class WebhookSignatureError extends PurpleumeError {
  readonly reason: WebhookSignatureFailure;

  constructor(reason: WebhookSignatureFailure, message: string) {
    super(`webhook_signature_${reason}`, message);
    this.reason = reason;
  }
}

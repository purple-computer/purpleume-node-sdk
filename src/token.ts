import { createHmac, createPrivateKey, createPublicKey, randomBytes, sign as cryptoSign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

import { ValidationError } from './errors.js';
import type { Grants, Identity, RegionId, RoomName, TrackSource } from './types.js';

/** Bounds of a token's lifetime in seconds (api/openapi.yaml, TokenRequest.ttl). */
export const MIN_TTL = 60;
export const DEFAULT_TTL = 3600;
/**
 * Region of a locally signed token when {@link MintOptions.region} is left
 * out: purpleUme places the room.
 */
export const DEFAULT_REGION = 'global';
export const MAX_TTL = 86400;
/** Counted in characters (code points). */
export const MAX_NAME_LENGTH = 128;
export const MAX_METADATA_LENGTH = 1024;

const AUDIENCE = 'rtc';
const DERIVE_LABEL = 'rtc-token-v1';
const SIGNING_KEY_LABEL = 'rtc-token-ed25519-v1';
// PKCS#8 wrapping of a raw 32-byte Ed25519 seed (RFC 8410): the DER prefix
// of PrivateKeyInfo { v1, id-Ed25519, OCTET STRING { OCTET STRING seed } }.
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const MAX_JTI_LENGTH = 128;
const MAX_TOKEN_LENGTH = 16 << 10;

const ROOM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const IDENTITY_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const REGION_RE = /^([a-z]{3}[0-9]?|global)$/;
// pum_sk_<ULID of the key id>_<random>. The random part is base64url and may
// itself contain "_"; the ULID has a fixed length, so the split is unambiguous.
const SECRET_RE = /^pum_sk_([0-7][0-9A-HJKMNP-TV-Z]{25})_[A-Za-z0-9_-]+$/;
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const SOURCES: readonly string[] = ['camera', 'microphone', 'screen'];
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Reports whether `s` is a legal room name. */
export function isValidRoom(s: unknown): s is RoomName {
  return typeof s === 'string' && ROOM_RE.test(s);
}

/** Reports whether `s` is a legal participant identity. */
export function isValidIdentity(s: unknown): s is Identity {
  return typeof s === 'string' && IDENTITY_RE.test(s);
}

/** Reports whether `s` has the shape of a region id (`global`). */
export function isValidRegion(s: unknown): s is RegionId {
  return typeof s === 'string' && REGION_RE.test(s);
}

/** The payload of a connection token, in wire order. */
export interface TokenClaims {
  /** API key id (`key_...`); equals the header `kid`. */
  iss: string;
  aud: 'rtc';
  /** Identity of the participant. */
  sub: string;
  /** Unique id of the token. */
  jti: string;
  /** Unix seconds. */
  iat: number;
  nbf: number;
  exp: number;
  room: string;
  region: string;
  name?: string | undefined;
  metadata?: string | undefined;
  grants?: Grants | undefined;
  moderation?: boolean | undefined;
  /** The room's maximum resolution; `720p` when absent. */
  maxResolution?: MaxResolution | undefined;
  /** The room's moderation mode; the project's setting when absent. */
  moderationMode?: ModerationMode | undefined;
}

/**
 * JWS algorithm a token is signed with. `EdDSA` (Ed25519) is the default:
 * purpleUMe's media servers hold only the public key. `HS256` is the legacy
 * format, accepted by the platform only during a transition period.
 */
export type TokenAlgorithm = 'EdDSA' | 'HS256';

/** A room's maximum resolution (claim `maxResolution`). */
export type MaxResolution = 'audio' | '720p' | '1080p' | '2160p';

const RESOLUTIONS: readonly string[] = ['audio', '720p', '1080p', '2160p'];

/**
 * A room's moderation mode (claim `moderationMode`): `auto` analyses one
 * frame every 1-5 seconds, `fixed` one frame every second.
 */
export type ModerationMode = 'auto' | 'fixed';

const MODERATION_MODES: readonly string[] = ['auto', 'fixed'];

/** Claims as passed to {@link signClaims}: `iss` and `aud` are filled in from the secret. */
export type TokenClaimsInput = Omit<TokenClaims, 'iss' | 'aud'> & { iss?: string | undefined; aud?: 'rtc' | undefined };

export interface MintOptions {
  room: RoomName;
  identity: Identity;
  /**
   * Region the client connects to. Normally left out: the default `"global"`
   * lets purpleUme place the room. A locally signed token never falls back
   * to the project's default region.
   */
  region?: RegionId | undefined;
  /** Seconds until the token expires: an integer from 60 to 86400. Default 3600. */
  ttl?: number | undefined;
  /** Display name shown to other participants (at most 128 characters). */
  name?: string | undefined;
  /** Opaque string delivered to other participants and in webhooks (at most 1024 characters). */
  metadata?: string | undefined;
  /** What the participant may do. Omit to allow everything. */
  grants?: Grants | undefined;
  /** Override the project's moderation default for this participant's video. */
  moderation?: boolean | undefined;
  /**
   * The room's maximum resolution: `audio`, `720p` (the default), `1080p`
   * (Business plan) or `2160p` (4K, Enterprise plan). It sets the price of the room's participant minutes and its
   * bitrate caps. The first participant who opens the room fixes it; give
   * every token of the room the same value.
   */
  maxResolution?: MaxResolution | undefined;
  /**
   * The room's moderation mode: `auto` (one frame every 1-5 seconds) or
   * `fixed` (one frame every second, priced higher). Omit for the project's
   * setting. Honoured only when the project allows token overrides
   * (`allowTokenOverride`); the first participant who opens the room fixes
   * it, later tokens join in the room's mode.
   */
  moderationMode?: ModerationMode | undefined;
  /** Token id. Default: a fresh ULID. */
  jti?: string | undefined;
  /** Issue time (a Date, or Unix seconds). Default: now. For tests. */
  now?: Date | number | undefined;
}

/** Header of a connection token. */
export interface TokenHeader {
  alg: string;
  typ?: string;
  kid?: string;
}

export interface DecodedToken {
  header: TokenHeader;
  claims: TokenClaims;
}

/**
 * Returns the key id (`key_<ULID>`) of an API key secret
 * (`pum_sk_<ULID>_<random>`). The error never contains the secret.
 */
export function keyIdFromSecret(apiSecret: string): string {
  const m = typeof apiSecret === 'string' ? SECRET_RE.exec(apiSecret) : null;
  if (!m) throw new ValidationError('apiSecret', 'is not an API key secret (expected "pum_sk_...")');
  return `key_${m[1]}`;
}

/**
 * Returns `HMAC-SHA256(key = secret, message = "rtc-token-v1")`: the key of
 * legacy HS256 tokens, and the input of {@link deriveSigningKey}.
 */
export function deriveVerifyKey(apiSecret: string): Buffer {
  return createHmac('sha256', Buffer.from(apiSecret, 'utf8')).update(DERIVE_LABEL).digest();
}

/**
 * Returns the 32-byte Ed25519 seed of the signing key:
 * `HMAC-SHA256(key = deriveVerifyKey(secret), message = "rtc-token-ed25519-v1")`.
 */
export function deriveSigningSeed(apiSecret: string): Buffer {
  return createHmac('sha256', deriveVerifyKey(apiSecret)).update(SIGNING_KEY_LABEL).digest();
}

/** Returns the Ed25519 private key connection tokens are signed with (docs/protocol.md 2.1). */
export function deriveSigningKey(apiSecret: string): KeyObject {
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, deriveSigningSeed(apiSecret)]), format: 'der', type: 'pkcs8' });
}

/**
 * Returns the Ed25519 public key that verifies the tokens of an API key, as
 * base64url without padding (what purpleUMe's media servers hold).
 */
export function derivePublicKey(apiSecret: string): string {
  const jwk = createPublicKey(deriveSigningKey(apiSecret)).export({ format: 'jwk' });
  return String(jwk.x);
}

/** True when every surrogate in `s` is part of a pair (the string is valid UTF-16). */
function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) i++;
    n++;
  }
  return n;
}

function checkText(field: string, value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ValidationError(field, 'must be a string');
  // A lone surrogate cannot be written as UTF-8; the server would reject or alter it.
  if (!isWellFormed(value) || codePoints(value) > max) {
    throw new ValidationError(field, `must be well-formed text of at most ${max} characters`);
  }
  return value;
}

function checkBoolean(field: string, value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new ValidationError(field, 'must be a boolean');
  return value;
}

function checkSeconds(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(field, 'must be a positive integer (Unix seconds)');
  }
  return value;
}

/**
 * Validates claims with the server's rules and returns the payload object
 * with its members in wire order.
 */
function buildPayload(keyId: string, c: TokenClaimsInput): Record<string, unknown> {
  if (c === null || typeof c !== 'object') throw new ValidationError('claims', 'must be an object');
  if (c.iss !== undefined && c.iss !== keyId) throw new ValidationError('iss', 'must be the key id of the API secret');
  if (c.aud !== undefined && c.aud !== AUDIENCE) throw new ValidationError('aud', 'must be "rtc"');
  if (!isValidIdentity(c.sub)) throw new ValidationError('identity', 'must be 1-128 characters of A-Z a-z 0-9 _ . : @ -');
  if (typeof c.jti !== 'string' || c.jti.length > MAX_JTI_LENGTH || !PRINTABLE_ASCII_RE.test(c.jti)) {
    throw new ValidationError('jti', 'must be 1-128 printable ASCII characters');
  }
  const iat = checkSeconds('iat', c.iat);
  const nbf = checkSeconds('nbf', c.nbf);
  const exp = checkSeconds('exp', c.exp);
  if (exp <= iat) throw new ValidationError('exp', 'must be after iat');
  if (exp - iat > MAX_TTL) throw new ValidationError('exp', 'exp - iat must not exceed 86400 seconds');
  if (nbf > exp) throw new ValidationError('nbf', 'must not be after exp');
  if (!isValidRoom(c.room)) throw new ValidationError('room', 'must be 1-128 characters of A-Z a-z 0-9 _ . : -');
  if (!isValidRegion(c.region)) throw new ValidationError('region', 'must be a region id such as "global"');
  const name = checkText('name', c.name, MAX_NAME_LENGTH);
  const metadata = checkText('metadata', c.metadata, MAX_METADATA_LENGTH);
  const moderation = checkBoolean('moderation', c.moderation);
  if (c.maxResolution !== undefined && c.maxResolution !== null && !RESOLUTIONS.includes(c.maxResolution as string)) {
    throw new ValidationError('maxResolution', 'must be "audio", "720p", "1080p" or "2160p"');
  }
  if (c.moderationMode !== undefined && c.moderationMode !== null && !MODERATION_MODES.includes(c.moderationMode as string)) {
    throw new ValidationError('moderationMode', 'must be "auto" or "fixed"');
  }

  const payload: Record<string, unknown> = { iss: keyId, aud: AUDIENCE, sub: c.sub, jti: c.jti, iat, nbf, exp, room: c.room, region: c.region };
  // Like the server, an empty name or metadata is left out.
  if (name) payload['name'] = name;
  if (metadata) payload['metadata'] = metadata;
  if (c.grants !== undefined && c.grants !== null) {
    if (typeof c.grants !== 'object' || Array.isArray(c.grants)) throw new ValidationError('grants', 'must be an object');
    const grants: Record<string, unknown> = {};
    const publish = checkBoolean('grants.publish', c.grants.publish);
    const subscribe = checkBoolean('grants.subscribe', c.grants.subscribe);
    if (publish !== undefined) grants['publish'] = publish;
    if (subscribe !== undefined) grants['subscribe'] = subscribe;
    const sources: unknown = c.grants.sources;
    if (sources !== undefined && sources !== null) {
      if (!Array.isArray(sources)) throw new ValidationError('grants.sources', 'must be an array');
      const seen = new Set<unknown>();
      for (const s of sources) {
        if (typeof s !== 'string' || !SOURCES.includes(s) || seen.has(s)) {
          throw new ValidationError('grants.sources', 'has an unknown or repeated source');
        }
        seen.add(s);
      }
      // An empty array is kept: it means no source may be published.
      grants['sources'] = [...(sources as TrackSource[])];
    }
    payload['grants'] = grants;
  }
  if (moderation !== undefined) payload['moderation'] = moderation;
  if (c.maxResolution) payload['maxResolution'] = c.maxResolution;
  if (c.moderationMode) payload['moderationMode'] = c.moderationMode;
  return payload;
}

const LINE_SEPARATOR = /\u{2028}/gu;
const PARAGRAPH_SEPARATOR = /\u{2029}/gu;
const BACKSLASH = '\\';

/**
 * JSON exactly as the server's encoder (Go, HTML escaping off) writes it.
 * JSON.stringify already agrees on everything else: compact, member order as
 * inserted, non-ASCII raw, < > & raw, control characters as short escapes
 * (\b \t \n \f \r) or lowercase \u00xx. The one difference is that Go writes
 * U+2028 and U+2029 as escapes (backslash-u 2028 / 2029) where JSON.stringify writes them raw.
 * Both characters can only occur inside strings, so replacing them is safe.
 */
function encodeJson(value: unknown): string {
  return JSON.stringify(value).replace(LINE_SEPARATOR, `${BACKSLASH}u2028`).replace(PARAGRAPH_SEPARATOR, `${BACKSLASH}u2029`);
}

interface SigningKeys {
  algorithm: TokenAlgorithm;
  verifyKey: Buffer;
  signingKey: KeyObject;
}

function sign(keyId: string, keys: SigningKeys, claims: TokenClaimsInput): string {
  const payload = encodeJson(buildPayload(keyId, claims));
  // The key id is "key_" + ULID, so it needs no JSON escaping.
  const header = `{"alg":"${keys.algorithm}","typ":"JWT","kid":"${keyId}"}`;
  const signingInput = `${Buffer.from(header, 'utf8').toString('base64url')}.${Buffer.from(payload, 'utf8').toString('base64url')}`;
  const sig =
    keys.algorithm === 'HS256'
      ? createHmac('sha256', keys.verifyKey).update(signingInput).digest('base64url')
      : cryptoSign(null, Buffer.from(signingInput, 'utf8'), keys.signingKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

function checkAlgorithm(value: unknown): TokenAlgorithm {
  if (value === undefined || value === null) return 'EdDSA';
  if (value !== 'EdDSA' && value !== 'HS256') throw new ValidationError('algorithm', 'must be "EdDSA" or "HS256"');
  return value;
}

/** Returns a ULID for `ms`: 48 bits of milliseconds, 80 random bits. */
function newUlid(ms: number): string {
  const bytes = Buffer.alloc(16);
  bytes.writeUIntBE(ms, 0, 6);
  randomBytes(10).copy(bytes, 6);
  // 128 bits in 26 characters of 5 bits: the first character holds 3 bits.
  let out = '';
  for (let i = 0; i < 26; i++) {
    let v = 0;
    for (let k = 0; k < 5; k++) {
      const bit = i * 5 + k - 2;
      v <<= 1;
      if (bit >= 0 && ((bytes[bit >> 3] ?? 0) & (0x80 >> (bit & 7))) !== 0) v |= 1;
    }
    out += CROCKFORD[v];
  }
  return out;
}

/**
 * Signs connection tokens locally, without a network call.
 *
 * ```ts
 * const at = new AccessToken({ apiSecret: process.env.PURPLEUME_API_SECRET! });
 * const token = at.mint({ room: 'standup', identity: 'user-42' });
 * ```
 */
export class AccessToken {
  /** Id of the API key (`key_...`). */
  readonly keyId: string;
  /** Algorithm the tokens are signed with (`EdDSA` unless `HS256` was asked for). */
  readonly algorithm: TokenAlgorithm;
  /** Ed25519 public key that verifies this key's EdDSA tokens, base64url. */
  readonly publicKey: string;
  // Private fields do not show up in console.log or JSON.stringify.
  readonly #keys: SigningKeys;

  /**
   * `algorithm` defaults to `EdDSA`. `HS256` signs the legacy format, which
   * the platform accepts only during a transition period.
   */
  constructor(options: { apiSecret: string; algorithm?: TokenAlgorithm | undefined }) {
    const apiSecret = options?.apiSecret;
    this.keyId = keyIdFromSecret(apiSecret);
    this.algorithm = checkAlgorithm(options?.algorithm);
    const signingKey = deriveSigningKey(apiSecret);
    this.#keys = { algorithm: this.algorithm, verifyKey: deriveVerifyKey(apiSecret), signingKey };
    this.publicKey = String(createPublicKey(signingKey).export({ format: 'jwk' }).x);
  }

  /** Returns a signed connection token for one participant in one room. */
  mint(options: MintOptions): string {
    if (options === null || typeof options !== 'object') throw new ValidationError('options', 'must be an object');
    const ttl = options.ttl ?? DEFAULT_TTL;
    if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < MIN_TTL || ttl > MAX_TTL) {
      throw new ValidationError('ttl', 'must be an integer number of seconds between 60 and 86400');
    }
    let ms: number;
    if (options.now === undefined || options.now === null) ms = Date.now();
    else if (options.now instanceof Date) ms = options.now.getTime();
    else ms = options.now * 1000;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) throw new ValidationError('now', 'must be a Date or Unix seconds');
    const iat = Math.floor(ms / 1000);
    return sign(this.keyId, this.#keys, {
      sub: options.identity,
      jti: options.jti ?? newUlid(Math.floor(ms)),
      iat,
      nbf: iat,
      exp: iat + ttl,
      room: options.room,
      region: options.region ?? DEFAULT_REGION,
      name: options.name,
      metadata: options.metadata,
      grants: options.grants,
      moderation: options.moderation,
      maxResolution: options.maxResolution,
      moderationMode: options.moderationMode,
    });
  }

  /**
   * Signs fully specified claims. Most callers want {@link AccessToken.mint};
   * this is for callers that control `jti`, `iat`, `nbf` and `exp` themselves.
   */
  sign(claims: TokenClaimsInput): string {
    return sign(this.keyId, this.#keys, claims);
  }
}

/** Mints one token: shorthand for `new AccessToken({ apiSecret }).mint(options)`. */
export function createToken(apiSecret: string, options: MintOptions, signing?: { algorithm?: TokenAlgorithm | undefined }): string {
  return new AccessToken({ apiSecret, algorithm: signing?.algorithm }).mint(options);
}

/** Signs fully specified claims: shorthand for `new AccessToken({ apiSecret }).sign(claims)`. */
export function signClaims(apiSecret: string, claims: TokenClaimsInput, signing?: { algorithm?: TokenAlgorithm | undefined }): string {
  return new AccessToken({ apiSecret, algorithm: signing?.algorithm }).sign(claims);
}

function decodeSegment(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new ValidationError('token', 'is not a connection token');
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new ValidationError('token', 'is not a connection token');
  }
}

/**
 * Returns the header and claims of a token WITHOUT verifying the signature
 * or the expiry. A debugging aid: never base a decision on its result.
 */
export function decodeToken(token: string): DecodedToken {
  if (typeof token !== 'string' || token === '' || token.length > MAX_TOKEN_LENGTH) {
    throw new ValidationError('token', 'is not a connection token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw new ValidationError('token', 'is not a connection token');
  const header = decodeSegment(parts[0] ?? '');
  const claims = decodeSegment(parts[1] ?? '');
  if (header === null || typeof header !== 'object' || claims === null || typeof claims !== 'object') {
    throw new ValidationError('token', 'is not a connection token');
  }
  return { header: header as TokenHeader, claims: claims as TokenClaims };
}

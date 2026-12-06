/**
 * `@purpleume/server`: the server-side SDK for purpleUMe.
 *
 * - mint connection tokens locally ({@link AccessToken}, {@link createToken}),
 * - call the REST API ({@link PurpleumeClient}),
 * - verify webhook deliveries ({@link verifyWebhook}).
 *
 * Server-side only: the API key secret must never reach a browser or a mobile app.
 */
export { VERSION } from './version.js';
export { ApiError, ConnectionError, PurpleumeError, ValidationError, WebhookSignatureError, isKnownApiErrorCode } from './errors.js';
export type { WebhookSignatureFailure } from './errors.js';
export {
  AccessToken,
  DEFAULT_REGION,
  DEFAULT_TTL,
  MAX_METADATA_LENGTH,
  MAX_NAME_LENGTH,
  MAX_TTL,
  MIN_TTL,
  createToken,
  decodeToken,
  derivePublicKey,
  deriveSigningKey,
  deriveSigningSeed,
  deriveTokenKeyMaterial,
  deriveVerifyKey,
  isValidIdentity,
  isValidRegion,
  isValidRoom,
  keyIdFromSecret,
  signClaims,
} from './token.js';
export type { DecodedToken, MaxResolution, MintOptions, TokenClaims, TokenClaimsInput, TokenHeader } from './token.js';
export {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  EventsApi,
  ModerationApi,
  ParticipantsApi,
  PurpleumeClient,
  RegionsApi,
  RoomsApi,
  TokensApi,
  UsageApi,
  WebhooksApi,
} from './client.js';
export type {
  ClientOptions,
  ListDeliveriesParams,
  ListEventsParams,
  ListIncidentsParams,
  ListParticipantsParams,
  ListRoomsParams,
  PageParams,
  RegionParams,
  RemoveParticipantParams,
  RequestOptions,
  UsageParams,
} from './client.js';
export {
  BodyTooLargeError,
  DEFAULT_TOLERANCE_SECONDS,
  EVENT_ID_HEADER,
  SIGNATURE_HEADER,
  isKnownEventType,
  readRawBody,
  signWebhook,
  verifyWebhook,
  verifyWebhookRequest,
  verifyWebhookSignature,
} from './webhook.js';
export type { HeadersLike, RawBody, VerifyWebhookOptions } from './webhook.js';
export { API_ERROR_CODES, EVENT_TYPES } from './types.js';
export type * from './types.js';

# Changelog

The website's changelog (https://purpleume.com/docs/changelog/) lists the changes that need action.

## 0.1.0-beta.3 (2026-12-09)

- The usage report's rows and totals carry `meters`, the minutes by meter, as `GET /v1/usage`
  returns them.

## 0.1.0-beta.2 (2026-12-08)

- The webhook types `moderation.paused` and `moderation.resumed`.
- The region list type gives each edge's location in `pop`.
- A retried `DELETE` (closing a room, removing a participant without a ban, deleting a webhook
  endpoint) that gets 404 after a server error or a broken connection counts as done.
- Listing every page stops when a cursor comes back a second time.

## 0.1.0-beta.1 (2026-12-07)

- Messages: `client.rooms.sendMessage()` (`POST /v1/rooms/{room}/messages`) and the token grant
  `message`.
- Tokens are signed with EdDSA only; the service no longer accepts HS256 tokens.
- New fields `ModerationSettings.allowDistillation`, `Track.layers` and `UsageReport.freeTier`.
- An empty `maxResolution` or `moderationMode` means "not set".

## 0.1.0-beta.0 (2026-11-30)

- First public release.
- Server SDK for Node.js: mint connection tokens locally, call the REST API (rooms, participants,
  usage, webhooks, events, moderation) and verify webhook deliveries.

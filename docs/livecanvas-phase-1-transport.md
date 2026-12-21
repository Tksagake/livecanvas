# LiveCanvas Phase 1 transport contract

The Live Deck session API has three deliberately separate channels.

## HTTP: resources and snapshots

- `GET /__live/sessions` returns the session summaries and current revision.
- `POST /__live/sessions` creates a session.
- `GET /__live/sessions/:id` returns a full session snapshot and revision.
- `PATCH /__live/sessions/:id` applies a validated partial update.
- `DELETE /__live/sessions/:id` removes a session.

HTTP remains the source for initial snapshots and ordinary resource operations. Responses are not used as a substitute for the live event channel.

## WebSocket: bidirectional realtime channel

Connect to `ws://<dev-server-host>:<port>/__live/ws`. This is a dedicated RFC 6455 WebSocket endpoint; it does not use Vite's HMR protocol.

Client messages are JSON:

```json
{ "type": "session.list" }
{ "type": "session.get", "sessionId": "live-..." }
{ "type": "session.update", "sessionId": "live-...", "patch": { "aiPaused": true } }
```

Server messages:

- `session.snapshot`: a session or session-list snapshot with its revision.
- `session.event`: a revisioned session change, carrying `open-slide:live-session` data.
- `session.error`: a stable error code for invalid messages, patches, or missing sessions.

Session changes are broadcast to connected local clients. The endpoint rejects non-loopback clients, enforces a maximum frame size, and closes connections during server shutdown.

## SSE: one-way event stream

Connect to `GET /__live/events` using the browser EventSource API. The first `snapshot` event carries the current session list and revision. Subsequent `open-slide:live-session` events carry revisioned changes. Comment heartbeats keep idle connections alive.

SSE is intentionally server-to-client. Presenter commands travel over the WebSocket or HTTP; model-provider streaming remains an upstream server-to-provider concern. Provider adapters already expose incremental events, which the Live Deck orchestration layer can forward through this event channel without coupling the browser to a provider SDK.

## Reconnect and ordering

Every event includes a monotonically increasing store revision. A client should load an HTTP snapshot after connecting/reconnecting, then ignore events whose revision is already represented by that snapshot. It must not replay presenter commands automatically after reconnect; commands need operation IDs before they can be retried safely.

## Security boundary

These routes are development-server-local functionality. HTTP, SSE and WebSocket access is restricted to loopback requests. Do not expose this adapter as a production network service. A production deployment needs an authenticated session transport and explicit origin/identity checks.

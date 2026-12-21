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
- `agent.event`: an incremental provider/agent event forwarded from the existing agent runner.
- `session.error`: a stable error code for invalid messages, patches, or missing sessions.

Session changes are broadcast to connected local clients. The endpoint rejects non-loopback and cross-origin clients, enforces a maximum frame size, and closes connections during server shutdown.

## SSE: one-way AI/provider event stream

Connect to `GET /__live/events` using the browser EventSource API. The server forwards the existing provider-independent agent event stream as `open-slide:live-ai` events. The Live Deck client subscribes to this stream for AI progress and to the dedicated WebSocket for session events. This includes assistant text deltas, tool lifecycle events, errors, questions and turn results. EventSource reconnects automatically; comment heartbeats keep idle connections alive.

The bridge is wired at the agent store subscription, so incremental provider events are forwarded as they arrive rather than waiting for a completed response. The browser receives a provider-neutral event envelope and does not need a provider SDK.

SSE is intentionally server-to-client. Presenter commands travel over WebSocket or HTTP. The upstream provider adapters continue to own their HTTP streaming protocol; this SSE endpoint is the server-to-browser fan-out, not a replacement provider API.

## Reconnect and ordering

Session events include a monotonically increasing store revision. The client loads an HTTP snapshot after each WebSocket connection/reconnection before relying on subsequent session events. AI/provider events are forwarded in order as they arrive; the client must not replay presenter commands automatically after reconnect because commands need operation IDs before they can be retried safely. It must not replay presenter commands automatically after reconnect; commands need operation IDs before they can be retried safely.

## Security boundary

These routes are development-server-local functionality. HTTP, SSE and WebSocket access is restricted to loopback requests; WebSocket upgrades and SSE requests also validate the request origin. Do not expose this adapter as a production network service. A production deployment needs an authenticated session transport and explicit origin/identity checks.

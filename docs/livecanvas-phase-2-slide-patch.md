# LiveCanvas Phase 2 — SlidePatch documents

Phase 2 adds an opt-in structured slide-document path. It does not replace or
convert the existing TSX slide editor. A deck can keep using
`/s/:slideId`; structured documents are available at `/s/:slideId/structured`
in the development server.

## Protocol and ownership

`packages/core/src/slide-patch/` contains the provider-neutral protocol:

- `SlideDocument` is a versioned component tree with applied patch IDs.
- `SlidePatch` supports `add`, `update`, `remove`, and `reorder` operations.
- Patches are atomic, complete-only, version checked, and idempotent by
  `patchId`. Replayed IDs require an identical fingerprint; changed payloads are
  rejected. Incomplete patches are rejected; a later complete patch with the
  same ID can be submitted after the output is finished. Agent ingress always
  normalizes the actor to `ai`, so model output cannot claim presenter ownership.
- AI actors can modify AI-owned subtrees. Presenter actors can modify the
  tree, while ownership checks prevent accidental cross-owner structural
  edits.
- `SlideHistory` retains bounded undo/redo snapshots and invalidates the redo
  branch after a new commit.
- `renderSlide` creates immutable snapshots and `diffSlideRender` creates
  incremental render instructions. `applyRenderDiff` applies a diff to the
  matching previous snapshot.

## Persistent documents

`packages/core/src/live/slide-documents.ts` stores documents and their history
in `node_modules/.open-slide/slide-documents.json`. Writes are debounced,
serialized, and performed through a unique temporary file followed by
`rename`. The file is validated on startup; malformed data is preserved and
reported rather than silently replaced. The store revision (`rev`) is
monotonic across all documents, while `document.version` is the per-document
patch version and can move backwards after undo/redo.

## HTTP and WebSocket contracts

HTTP resources are under `/__live/slides`:

- `GET /__live/slides` lists snapshots.
- `GET /__live/slides/:slideId` returns or lazily creates a blank snapshot.
- `POST /__live/slides/:slideId/patches` accepts `{ "patch": SlidePatch }`.
- `POST /__live/slides/:slideId/undo` and `/redo` restore history snapshots.
- `DELETE /__live/slides/:slideId` removes a document.

Mutation responses contain the full snapshot, including `document`, `render`,
`canUndo`, `canRedo`, and the shared store `rev`. `If-Match` can be used for
optimistic revision checks. Patch validation failures use stable error codes;
version conflicts return `409`.

The existing dedicated WebSocket at `/__live/ws` also accepts:

```json
{ "type": "slide.get", "slideId": "deck", "requestId": "1" }
{ "type": "slide.patch", "slideId": "deck", "patch": { } }
{ "type": "slide.undo", "slideId": "deck", "requestId": "2" }
{ "type": "slide.redo", "slideId": "deck", "requestId": "3" }
```

Responses are `slide.snapshot`, `slide.updated`, or `slide.error`. Document
changes are broadcast as `slide.event` with `open-slide:live-slide` data. The
payload includes both a full render and a render diff so clients can apply an
incremental update only when both the store `baseRev` and document `baseVersion`
match the current snapshot; otherwise they fall back to the full render after a
gap or undo/redo branch change.

## Agent bridge and browser integration

Providers can emit a provider-neutral `slide-patch` event with `slideId` and
`patch`. The agent runner records it in the existing agent event stream, and
the LiveCanvas transport applies it to the same document store before
forwarding the event. OpenRouter and Gemini expose an `apply_slide_patch`
tools for reading the current snapshot and applying structured edits. Validation errors are emitted as
`slide-patch-error` and `slide.error` events.

Claude and Codex use the same provider-neutral output format as a fallback:
assistant text can contain complete `<open-slide-patch>` envelopes shaped like
`{"slideId":"deck","patch":{...}}`. The adapters buffer partial text and parse
only complete envelopes. On turn completion, failure, or stream shutdown,
incomplete blocks emit `slide-patch-error` with `interrupted`, `malformed_json`,
`invalid_envelope`, or `too_large` as appropriate; they never reach the document
store. Repeated identical output is deduplicated by the mapper.

The browser reuses the Phase 1 WebSocket/SSE lifecycle through
`use-live-session.ts`. `use-slide-document.ts` loads snapshots, discards stale
revisions, applies matching render diffs, falls back to full renders, and
reloads on transport resynchronization. The structured route renders text,
image, shape, and group components and exposes undo/redo controls.

These endpoints retain the Phase 1 loopback and origin security boundary.
They are development-server functionality, not an authenticated production
API.

## Scope boundary

This phase does not automatically migrate existing TSX decks, implement
speech recognition, presenter controls, offline/local AI, or a general
AI-to-TSX composition engine. Structured rendering is intentionally limited
to the component kinds and props defined by the protocol.

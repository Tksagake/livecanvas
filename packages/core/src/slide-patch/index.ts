export { SlideHistory, type SlideHistorySnapshot } from './history.ts';
export {
  applySlidePatch,
  cloneSlideDocument,
  createSlideDocument,
  jsonEqual,
  normalizeAgentSlidePatch,
  slidePatchFingerprint,
  validateSlideDocument,
  validateSlidePatch,
} from './protocol.ts';
export { applyRenderDiff, diffSlideRender, renderSlide } from './renderer.ts';
export {
  createSlidePatchOutputParser,
  parseSlidePatchOutput,
  SLIDE_PATCH_CLOSE_TAG,
  SLIDE_PATCH_OPEN_TAG,
  type SlidePatchOutputError,
  type SlidePatchOutputErrorCode,
  type SlidePatchOutputHandlers,
} from './output.ts';
export {
  COMPONENT_KINDS,
  CONTENT_OWNERS,
  type ComponentKind,
  type ContentOwner,
  type JsonValue,
  type RenderComponent,
  type RenderDiff,
  type RenderedSlide,
  type RenderInstruction,
  type RenderNode,
  SLIDE_PATCH_PROTOCOL_VERSION,
  type SlideComponent,
  type SlideDocument,
  type SlidePatch,
  type SlidePatchErrorCode,
  type SlidePatchFailure,
  type SlidePatchOperation,
  type SlidePatchResult,
} from './types.ts';

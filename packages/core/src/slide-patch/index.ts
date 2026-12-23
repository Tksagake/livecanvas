export { SlideHistory } from './history.ts';
export {
  applySlidePatch,
  createSlideDocument,
  jsonEqual,
} from './protocol.ts';
export { diffSlideRender, renderSlide } from './renderer.ts';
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
  type SlidePatchOperation,
  type SlidePatchResult,
} from './types.ts';

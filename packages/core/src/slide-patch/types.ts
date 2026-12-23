export const SLIDE_PATCH_PROTOCOL_VERSION = 1 as const;
export const CONTENT_OWNERS = ['ai', 'presenter'] as const;
export const COMPONENT_KINDS = ['text', 'image', 'shape', 'group'] as const;

export type ContentOwner = (typeof CONTENT_OWNERS)[number];
export type ComponentKind = (typeof COMPONENT_KINDS)[number];
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type SlideComponent = {
  id: string;
  kind: ComponentKind;
  props: Record<string, JsonValue>;
  owner: ContentOwner;
  children?: SlideComponent[];
};

export type SlideDocument = {
  slideId: string;
  version: number;
  root: SlideComponent;
  appliedPatchIds: string[];
};

export type SlidePatchOperation =
  | {
      id: string;
      kind: 'add';
      component: SlideComponent;
      parentId?: string;
      index?: number;
    }
  | {
      id: string;
      kind: 'update';
      componentId: string;
      props: Record<string, JsonValue>;
    }
  | {
      id: string;
      kind: 'remove';
      componentId: string;
    }
  | {
      id: string;
      kind: 'reorder';
      componentId: string;
      parentId?: string;
      index: number;
    };

export type SlidePatch = {
  protocolVersion: typeof SLIDE_PATCH_PROTOCOL_VERSION;
  patchId: string;
  baseVersion: number;
  actor: ContentOwner;
  complete: boolean;
  operations: SlidePatchOperation[];
};

export type SlidePatchErrorCode =
  | 'invalid_patch'
  | 'incomplete_patch'
  | 'version_conflict'
  | 'invalid_operation'
  | 'not_found'
  | 'ownership_violation'
  | 'invalid_tree'
  | 'cycle';

export type SlidePatchResult =
  | { ok: true; document: SlideDocument; duplicate: boolean }
  | { ok: false; error: { code: SlidePatchErrorCode; message: string } };

export type SlidePatchFailure = Extract<SlidePatchResult, { ok: false }>;

export type RenderComponent = Omit<SlideComponent, 'children'>;

export type RenderNode = RenderComponent & {
  children: RenderNode[];
};

export type RenderedSlide = {
  version: number;
  root: RenderNode;
};

export type RenderInstruction =
  | { type: 'upsert'; component: RenderComponent }
  | { type: 'remove'; componentId: string }
  | { type: 'reorder'; parentId: string; childIds: string[] };

export type RenderDiff = {
  version: number;
  instructions: RenderInstruction[];
};

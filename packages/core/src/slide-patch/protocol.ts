import {
  COMPONENT_KINDS,
  CONTENT_OWNERS,
  type ComponentKind,
  type ContentOwner,
  type JsonValue,
  SLIDE_PATCH_PROTOCOL_VERSION,
  type SlideComponent,
  type SlideDocument,
  type SlidePatch,
  type SlidePatchErrorCode,
  type SlidePatchFailure,
  type SlidePatchOperation,
  type SlidePatchResult,
} from './types.ts';

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_JSON_DEPTH = 12;

type Failure = SlidePatchFailure;
type LocatedComponent = { node: SlideComponent; parent: SlideComponent | null };

function fail(code: SlidePatchErrorCode, message: string): Failure {
  return { ok: false, error: { code, message } };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function isJsonValue(value: unknown, seen = new Set<object>(), depth = 0): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (!value || typeof value !== 'object' || depth > MAX_JSON_DEPTH || seen.has(value))
    return false;
  if (Array.isArray(value)) {
    seen.add(value);
    const valid = value.every((item) => isJsonValue(item, seen, depth + 1));
    seen.delete(value);
    return valid;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  seen.add(value);
  const valid = Object.values(value).every((item) => isJsonValue(item, seen, depth + 1));
  seen.delete(value);
  return valid;
}

function isJsonObject(value: unknown): value is Record<string, JsonValue> {
  return isPlainRecord(value) && Object.values(value).every((item) => isJsonValue(item));
}

function cloneJsonValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => cloneJsonValue(item));
  if (value && typeof value === 'object') {
    const clone: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) clone[key] = cloneJsonValue(item);
    return clone;
  }
  return value;
}

function cloneProps(props: Record<string, JsonValue>): Record<string, JsonValue> {
  return cloneJsonValue(props) as Record<string, JsonValue>;
}

export function jsonEqual(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
  }
  return false;
}

function cloneComponent(component: SlideComponent): SlideComponent {
  return {
    id: component.id,
    kind: component.kind,
    props: cloneProps(component.props),
    owner: component.owner,
    ...(component.children
      ? { children: component.children.map((child) => cloneComponent(child)) }
      : {}),
  };
}

function cloneDocument(document: SlideDocument): SlideDocument {
  return {
    slideId: document.slideId,
    version: document.version,
    root: cloneComponent(document.root),
    appliedPatchIds: [...document.appliedPatchIds],
  };
}

export function cloneSlideDocument(document: SlideDocument): SlideDocument {
  return cloneDocument(document);
}

export function validateSlideDocument(document: unknown): string | null {
  return validateDocument(document as SlideDocument);
}

function validateComponent(
  value: unknown,
  ids = new Set<string>(),
  ancestors = new Set<object>(),
): string | null {
  if (!isPlainRecord(value)) return 'component must be a plain object';
  const allowed = new Set(['id', 'kind', 'props', 'owner', 'children']);
  if (Object.keys(value).some((key) => !allowed.has(key))) return 'component has unknown fields';
  const { id, kind, props, owner, children } = value;
  if (!isId(id)) return 'component has an invalid id';
  if (ids.has(id)) return `duplicate component id: ${id}`;
  if (typeof kind !== 'string' || !COMPONENT_KINDS.includes(kind as ComponentKind)) {
    return `component ${id} has an invalid kind`;
  }
  if (!isJsonObject(props)) return `component ${id} has invalid props`;
  if (typeof owner !== 'string' || !CONTENT_OWNERS.includes(owner as ContentOwner)) {
    return `component ${id} has an invalid owner`;
  }
  if (children !== undefined && !Array.isArray(children))
    return `component ${id} has invalid children`;
  if (kind !== 'group' && Array.isArray(children) && children.length > 0) {
    return `component ${id} has children but is not a group`;
  }
  if (ancestors.has(value)) return `component ${id} contains a cycle`;
  ids.add(id);
  ancestors.add(value);
  for (const child of (children as unknown[] | undefined) ?? []) {
    const error = validateComponent(child, ids, ancestors);
    if (error) return error;
  }
  ancestors.delete(value);
  return null;
}

function validateDocument(document: SlideDocument): string | null {
  if (!isPlainRecord(document)) return 'document must be a plain object';
  if (typeof document.slideId !== 'string' || !document.slideId)
    return 'document has an invalid slide id';
  if (!Number.isSafeInteger(document.version) || document.version < 0)
    return 'document has an invalid version';
  if (
    !Array.isArray(document.appliedPatchIds) ||
    document.appliedPatchIds.some((id) => !isId(id))
  ) {
    return 'document has invalid patch ids';
  }
  if (new Set(document.appliedPatchIds).size !== document.appliedPatchIds.length) {
    return 'document has duplicate patch ids';
  }
  if (!isPlainRecord(document.root)) return 'document root must be an object';
  if (document.root.kind !== 'group') return 'document root must be a group';
  return validateComponent(document.root);
}

function locate(
  root: SlideComponent,
  id: string,
  parent: SlideComponent | null = null,
): LocatedComponent | null {
  if (root.id === id) return { node: root, parent };
  for (const child of root.children ?? []) {
    const found = locate(child, id, root);
    if (found) return found;
  }
  return null;
}

function componentIds(component: SlideComponent, ids = new Set<string>()): Set<string> {
  ids.add(component.id);
  for (const child of component.children ?? []) componentIds(child, ids);
  return ids;
}

function isDescendant(ancestor: SlideComponent, candidate: SlideComponent): boolean {
  if (ancestor === candidate) return true;
  return (ancestor.children ?? []).some((child) => isDescendant(child, candidate));
}

function canModifyNode(component: SlideComponent, actor: ContentOwner): boolean {
  return actor === 'presenter' || component.owner === 'ai';
}

function canModifySubtree(component: SlideComponent, actor: ContentOwner): boolean {
  if (actor === 'presenter') return true;
  if (component.owner !== 'ai') return false;
  return (component.children ?? []).every((child) => canModifySubtree(child, actor));
}

function canAddComponent(component: SlideComponent, actor: ContentOwner): boolean {
  return (
    component.owner === actor &&
    (component.children ?? []).every((child) => canAddComponent(child, actor))
  );
}

function canUseParent(parent: SlideComponent, actor: ContentOwner, root: SlideComponent): boolean {
  return actor === 'presenter' || parent === root || parent.owner === actor;
}

function validatePatchShape(value: unknown): string | null {
  if (!isPlainRecord(value)) return 'patch must be a plain object';
  const allowed = new Set([
    'protocolVersion',
    'patchId',
    'baseVersion',
    'actor',
    'complete',
    'operations',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return 'patch has unknown fields';
  if (value.protocolVersion !== SLIDE_PATCH_PROTOCOL_VERSION) return 'unsupported protocol version';
  if (!isId(value.patchId)) return 'patch has an invalid id';
  if (!Number.isSafeInteger(value.baseVersion) || (value.baseVersion as number) < 0) {
    return 'patch has an invalid base version';
  }
  if (typeof value.actor !== 'string' || !CONTENT_OWNERS.includes(value.actor as ContentOwner)) {
    return 'patch has an invalid actor';
  }
  if (typeof value.complete !== 'boolean') return 'patch complete flag must be boolean';
  if (!Array.isArray(value.operations) || value.operations.length === 0)
    return 'patch must contain operations';
  return null;
}

function validateOperationShape(value: unknown): string | null {
  if (!isPlainRecord(value)) return 'operation must be a plain object';
  if (!isId(value.id)) return 'operation has an invalid id';
  const common = new Set(['id', 'kind']);
  if (value.kind === 'add') {
    const allowed = new Set([...common, 'component', 'parentId', 'index']);
    if (Object.keys(value).some((key) => !allowed.has(key)))
      return 'add operation has unknown fields';
    if (value.parentId !== undefined && !isId(value.parentId))
      return 'add operation has an invalid parent id';
    if (
      value.index !== undefined &&
      (!Number.isSafeInteger(value.index) || (value.index as number) < 0)
    ) {
      return 'add operation has an invalid index';
    }
    return value.component === undefined ? 'add operation is missing a component' : null;
  }
  if (value.kind === 'update') {
    const allowed = new Set([...common, 'componentId', 'props']);
    if (Object.keys(value).some((key) => !allowed.has(key)))
      return 'update operation has unknown fields';
    if (!isId(value.componentId)) return 'update operation has an invalid component id';
    return isJsonObject(value.props) ? null : 'update operation has invalid props';
  }
  if (value.kind === 'remove') {
    const allowed = new Set([...common, 'componentId']);
    if (Object.keys(value).some((key) => !allowed.has(key)))
      return 'remove operation has unknown fields';
    return isId(value.componentId) ? null : 'remove operation has an invalid component id';
  }
  if (value.kind === 'reorder') {
    const allowed = new Set([...common, 'componentId', 'parentId', 'index']);
    if (Object.keys(value).some((key) => !allowed.has(key)))
      return 'reorder operation has unknown fields';
    if (!isId(value.componentId)) return 'reorder operation has an invalid component id';
    if (value.parentId !== undefined && !isId(value.parentId))
      return 'reorder operation has an invalid parent id';
    return Number.isSafeInteger(value.index) && (value.index as number) >= 0
      ? null
      : 'reorder operation has an invalid index';
  }
  return 'operation has an unknown kind';
}

export function validateSlidePatch(value: unknown): Failure | null {
  const patchError = validatePatchShape(value);
  if (patchError) return fail('invalid_patch', patchError);
  const patch = value as SlidePatch;
  if (!patch.complete) return fail('incomplete_patch', 'incomplete patches are not committed');
  const operationIds = new Set<string>();
  for (const operation of patch.operations) {
    const shapeError = validateOperationShape(operation);
    if (shapeError) return fail('invalid_operation', shapeError);
    if (operationIds.has(operation.id)) {
      return fail('invalid_operation', `duplicate operation id: ${operation.id}`);
    }
    operationIds.add(operation.id);
    if (operation.kind === 'add') {
      const componentError = validateComponent(operation.component);
      if (componentError) return fail('invalid_operation', componentError);
    }
  }
  return null;
}

export function normalizeAgentSlidePatch(patch: SlidePatch): SlidePatch {
  return { ...patch, actor: 'ai' };
}

export function slidePatchFingerprint(patch: SlidePatch): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, normalize(record[key])]),
      );
    }
    return value;
  };
  const serialized = JSON.stringify(normalize(patch));
  if (serialized === undefined) throw new Error('patch could not be fingerprinted');
  return serialized;
}

function applyOperation(
  document: SlideDocument,
  operation: SlidePatchOperation,
  actor: ContentOwner,
): Failure | null {
  const shapeError = validateOperationShape(operation);
  if (shapeError) return fail('invalid_operation', shapeError);
  if (operation.kind === 'add') {
    const componentError = validateComponent(operation.component);
    if (componentError) return fail('invalid_operation', componentError);
    if (!canAddComponent(operation.component, actor)) {
      return fail('ownership_violation', 'a new component subtree must belong to the patch actor');
    }
    for (const id of componentIds(operation.component)) {
      if (locate(document.root, id))
        return fail('invalid_operation', `component id already exists: ${id}`);
    }
    const parent = operation.parentId
      ? locate(document.root, operation.parentId)?.node
      : document.root;
    if (!parent) return fail('not_found', `parent not found: ${operation.parentId}`);
    if (parent.kind !== 'group')
      return fail('invalid_operation', 'components can only be added to groups');
    if (!canUseParent(parent, actor, document.root))
      return fail('ownership_violation', 'actor cannot add to this parent');
    const children = parent.children ?? [];
    const index = operation.index ?? children.length;
    if (index > children.length) return fail('invalid_operation', 'add index is out of bounds');
    parent.children = children;
    children.splice(index, 0, cloneComponent(operation.component));
    return null;
  }
  const located = locate(document.root, operation.componentId);
  if (!located) return fail('not_found', `component not found: ${operation.componentId}`);
  if (operation.kind === 'update') {
    if (!canModifyNode(located.node, actor))
      return fail('ownership_violation', 'actor cannot update this component');
    located.node.props = { ...located.node.props, ...cloneProps(operation.props) };
    return null;
  }
  if (!located.parent)
    return fail('invalid_operation', 'the document root cannot be removed or reordered');
  if (!canModifySubtree(located.node, actor)) {
    return fail('ownership_violation', 'actor cannot modify this component subtree');
  }
  if (!canUseParent(located.parent, actor, document.root)) {
    return fail('ownership_violation', 'actor cannot modify this component parent');
  }
  if (operation.kind === 'remove') {
    located.parent.children = (located.parent.children ?? []).filter(
      (child) => child !== located.node,
    );
    return null;
  }
  const newParent = operation.parentId
    ? locate(document.root, operation.parentId)?.node
    : located.parent;
  if (!newParent) return fail('not_found', `parent not found: ${operation.parentId}`);
  if (newParent.kind !== 'group')
    return fail('invalid_operation', 'components can only be reordered into groups');
  if (isDescendant(located.node, newParent))
    return fail('cycle', 'a component cannot be moved into its own subtree');
  if (!canUseParent(newParent, actor, document.root))
    return fail('ownership_violation', 'actor cannot reorder into this parent');
  located.parent.children = (located.parent.children ?? []).filter(
    (child) => child !== located.node,
  );
  const children = newParent.children ?? [];
  if (operation.index > children.length)
    return fail('invalid_operation', 'reorder index is out of bounds');
  newParent.children = children;
  children.splice(operation.index, 0, located.node);
  return null;
}

export function createSlideDocument(slideId: string, root?: SlideComponent): SlideDocument {
  if (!slideId) throw new Error('slide id is required');
  const document: SlideDocument = {
    slideId,
    version: 0,
    root: root ?? { id: 'root', kind: 'group', props: {}, owner: 'presenter', children: [] },
    appliedPatchIds: [],
  };
  const error = validateDocument(document);
  if (error) throw new Error(error);
  document.root = cloneComponent(document.root);
  return document;
}

export function applySlidePatch(document: SlideDocument, patch: SlidePatch): SlidePatchResult {
  const documentError = validateDocument(document);
  if (documentError) return fail('invalid_tree', documentError);
  const patchError = validateSlidePatch(patch);
  if (patchError) return patchError;
  if (document.appliedPatchIds.includes(patch.patchId))
    return { ok: true, document, duplicate: true };
  if (patch.baseVersion !== document.version) {
    return fail(
      'version_conflict',
      `expected base version ${document.version}, received ${patch.baseVersion}`,
    );
  }

  const working = cloneDocument(document);
  const operationIds = new Set<string>();
  for (const operation of patch.operations) {
    const shapeError = validateOperationShape(operation);
    if (shapeError) return fail('invalid_operation', shapeError);
    if (operationIds.has(operation.id))
      return fail('invalid_operation', `duplicate operation id: ${operation.id}`);
    operationIds.add(operation.id);
    const error = applyOperation(working, operation, patch.actor);
    if (error) return error;
  }
  working.version = document.version + 1;
  working.appliedPatchIds = [...document.appliedPatchIds, patch.patchId];
  const finalError = validateDocument(working);
  if (finalError) return fail('invalid_tree', finalError);
  return { ok: true, document: working, duplicate: false };
}

import { jsonEqual } from './protocol.ts';
import type {
  RenderComponent,
  RenderDiff,
  RenderedSlide,
  RenderInstruction,
  RenderNode,
  SlideComponent,
  SlideDocument,
} from './types.ts';

function cloneProps(props: RenderComponent['props']): RenderComponent['props'] {
  return JSON.parse(JSON.stringify(props)) as RenderComponent['props'];
}

function renderNode(component: SlideComponent): RenderNode {
  const { children, ...data } = component;
  return {
    ...data,
    props: cloneProps(component.props),
    children: (children ?? []).map((child) => renderNode(child)),
  };
}

export function renderSlide(document: SlideDocument): RenderedSlide {
  return { version: document.version, root: renderNode(document.root) };
}

type FlatNode = {
  component: SlideComponent;
  childIds: string[];
};

function flatten(root: SlideComponent): { nodes: Map<string, FlatNode>; order: string[] } {
  const nodes = new Map<string, FlatNode>();
  const order: string[] = [];
  const visit = (component: SlideComponent) => {
    if (nodes.has(component.id)) throw new Error(`duplicate component id: ${component.id}`);
    const childIds = (component.children ?? []).map((child) => child.id);
    nodes.set(component.id, { component, childIds });
    order.push(component.id);
    for (const child of component.children ?? []) visit(child);
  };
  visit(root);
  return { nodes, order };
}

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export function diffSlideRender(previous: SlideDocument | null, next: SlideDocument): RenderDiff {
  const before = previous ? flatten(previous.root) : null;
  const after = flatten(next.root);
  const instructions: RenderInstruction[] = [];

  for (const id of after.order) {
    const flat = after.nodes.get(id);
    if (!flat) continue;
    const component = flat.component;
    const prior = before?.nodes.get(id)?.component;
    if (
      !prior ||
      prior.kind !== component.kind ||
      prior.owner !== component.owner ||
      !jsonEqual(prior.props, component.props)
    ) {
      instructions.push({
        type: 'upsert',
        component: {
          id: component.id,
          kind: component.kind,
          props: cloneProps(component.props),
          owner: component.owner,
        },
      });
    }
  }

  if (before) {
    for (const id of [...before.order].reverse()) {
      if (!after.nodes.has(id)) instructions.push({ type: 'remove', componentId: id });
    }
  }

  for (const id of after.order) {
    const flat = after.nodes.get(id);
    if (!flat) continue;
    const component = flat.component;
    const childIds = (component.children ?? []).map((child) => child.id);
    const priorChildIds = before?.nodes.get(id)?.childIds;
    if (!sameIds(priorChildIds ?? [], childIds)) {
      instructions.push({ type: 'reorder', parentId: id, childIds });
    }
  }

  return { version: next.version, instructions };
}

/**
 * Apply a render diff to the snapshot it was generated from. The caller is
 * responsible for checking the document version before applying a diff; a
 * full render remains the fallback for a stale or partially received snapshot.
 */
export function applyRenderDiff(previous: RenderedSlide, diff: RenderDiff): RenderedSlide {
  const nodes = new Map<string, RenderNode>();
  const childIds = new Map<string, string[]>();

  const visit = (node: RenderNode) => {
    if (nodes.has(node.id)) throw new Error(`duplicate component id: ${node.id}`);
    nodes.set(node.id, { ...node, props: cloneProps(node.props), children: [] });
    childIds.set(node.id, node.children.map((child) => child.id));
    for (const child of node.children) visit(child);
  };
  visit(previous.root);

  const removeFromParents = (componentId: string) => {
    for (const [parentId, ids] of childIds) {
      childIds.set(parentId, ids.filter((id) => id !== componentId));
    }
  };

  for (const instruction of diff.instructions) {
    if (instruction.type === 'upsert') {
      const component = instruction.component;
      nodes.set(component.id, {
        ...component,
        props: cloneProps(component.props),
        children: [],
      });
      if (!childIds.has(component.id)) childIds.set(component.id, []);
      continue;
    }
    if (instruction.type === 'remove') {
      nodes.delete(instruction.componentId);
      childIds.delete(instruction.componentId);
      removeFromParents(instruction.componentId);
      continue;
    }
    const ids = [...instruction.childIds];
    if (!nodes.has(instruction.parentId)) throw new Error(`unknown parent: ${instruction.parentId}`);
    if (new Set(ids).size !== ids.length || ids.some((id) => !nodes.has(id))) {
      throw new Error(`invalid reorder for parent: ${instruction.parentId}`);
    }
    childIds.set(instruction.parentId, ids);
  }

  const built = new Set<string>();
  const build = (id: string, ancestors: Set<string>): RenderNode => {
    if (ancestors.has(id)) throw new Error(`component cycle at: ${id}`);
    if (built.has(id)) throw new Error(`duplicate component id: ${id}`);
    const node = nodes.get(id);
    if (!node) throw new Error(`unknown component: ${id}`);
    built.add(id);
    const nextAncestors = new Set(ancestors).add(id);
    const children = (childIds.get(id) ?? []).map((childId) => build(childId, nextAncestors));
    return { ...node, props: cloneProps(node.props), children };
  };

  return { version: diff.version, root: build(previous.root.id, new Set()) };
}

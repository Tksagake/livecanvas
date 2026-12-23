import type { CSSProperties, ReactNode } from 'react';
import { Fragment } from 'react';
import type { RenderedSlide, RenderNode } from '../../../slide-patch/types';

function styleFromProps(props: RenderNode['props']): CSSProperties {
  const value = props.style;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const style: Record<string, string | number> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' || typeof item === 'number') style[key] = item;
  }
  return style as CSSProperties;
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function renderNode(node: RenderNode): ReactNode {
  const common = {
    'data-component-id': node.id,
    'data-owner': node.owner,
    style: styleFromProps(node.props),
  };
  if (node.kind === 'text') {
    return (
      <div key={node.id} {...common}>
        {textValue(node.props.text)}
      </div>
    );
  }
  if (node.kind === 'image') {
    const src = textValue(node.props.src);
    if (!src) return null;
    return <img key={node.id} {...common} src={src} alt={textValue(node.props.alt)} />;
  }
  if (node.kind === 'shape') return <div key={node.id} {...common} />;
  return (
    <div key={node.id} {...common}>
      {node.children.map((child) => (
        <Fragment key={child.id}>{renderNode(child)}</Fragment>
      ))}
    </div>
  );
}

export function SlidePatchRenderer({ slide }: { slide: RenderedSlide }) {
  return (
    <div data-slide-patch-version={slide.version} style={{ width: '100%', height: '100%' }}>
      {renderNode(slide.root)}
    </div>
  );
}

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createSlideDocument, renderSlide } from '../../../slide-patch/index';
import { SlidePatchRenderer } from './renderer';

describe('SlidePatchRenderer', () => {
  it('renders structured text, groups, images, and escaped content', () => {
    const document = createSlideDocument('deck', {
      id: 'root',
      kind: 'group',
      props: {},
      owner: 'presenter',
      children: [
        {
          id: 'note',
          kind: 'text',
          props: { text: '<Hello>' },
          owner: 'ai',
        },
        {
          id: 'picture',
          kind: 'image',
          props: { src: 'https://example.com/picture.png', alt: 'A picture' },
          owner: 'presenter',
        },
      ],
    });

    const html = renderToStaticMarkup(<SlidePatchRenderer slide={renderSlide(document)} />);
    expect(html).toContain('data-slide-patch-version="0"');
    expect(html).toContain('data-component-id="note"');
    expect(html).toContain('&lt;Hello&gt;');
    expect(html).toContain('src="https://example.com/picture.png"');
    expect(html).toContain('alt="A picture"');
  });
});

import { useParams } from 'react-router-dom';
import { SlidePatchRenderer } from '../components/slide-patch/renderer';
import { useSlideDocument } from '../lib/live/use-slide-document';

export function StructuredSlide() {
  const { slideId } = useParams();
  const { snapshot, error, loading, undo, redo } = useSlideDocument(slideId ?? null);

  return (
    <main style={{ display: 'grid', gap: 16, minHeight: '100vh', padding: 24 }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <strong>Structured slide: {slideId}</strong>
        {snapshot && <span>Version {snapshot.document.version}</span>}
        <button
          type="button"
          disabled={!snapshot?.canUndo}
          onClick={() => void undo().catch(() => {})}
        >
          Undo
        </button>
        <button
          type="button"
          disabled={!snapshot?.canRedo}
          onClick={() => void redo().catch(() => {})}
        >
          Redo
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      {snapshot ? (
        <SlidePatchRenderer slide={snapshot.render} />
      ) : (
        <p>{loading ? 'Loading slide…' : 'Slide unavailable'}</p>
      )}
    </main>
  );
}

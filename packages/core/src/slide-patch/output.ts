import type { SlidePatch } from './types.ts';

export const SLIDE_PATCH_OPEN_TAG = '<open-slide-patch>';
export const SLIDE_PATCH_CLOSE_TAG = '</open-slide-patch>';

const MAX_OUTPUT_CHARS = 256 * 1024;

export type SlidePatchOutputErrorCode =
  | 'interrupted'
  | 'malformed_json'
  | 'invalid_envelope'
  | 'too_large';

export type SlidePatchOutputError = {
  slideId?: string;
  patchId?: string;
  code: SlidePatchOutputErrorCode;
  message: string;
};

export type SlidePatchOutputHandlers = {
  onPatch: (slideId: string, patch: SlidePatch) => void;
  onError: (error: SlidePatchOutputError) => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function idFromText(text: string, key: 'slideId' | 'patchId'): string | undefined {
  const match = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(text);
  return match?.[1];
}

// A closing tag inside a JSON string is content, not the end of the block.
function findCloseTag(text: string): number {
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (text.startsWith(SLIDE_PATCH_CLOSE_TAG, index)) return index;
  }
  return -1;
}

function partialOpenTagSuffix(text: string): number {
  const maximum = Math.min(SLIDE_PATCH_OPEN_TAG.length - 1, text.length);
  for (let length = maximum; length > 0; length -= 1) {
    if (SLIDE_PATCH_OPEN_TAG.startsWith(text.slice(-length))) return length;
  }
  return 0;
}

/**
 * Incrementally extracts `{slideId, patch}` envelopes from assistant text.
 * Only complete envelopes are emitted. `finish` reports an interrupted block
 * instead of committing a partial patch.
 */
export function createSlidePatchOutputParser(handlers: SlidePatchOutputHandlers) {
  let buffer = '';
  let active = false;

  const reset = () => {
    buffer = '';
    active = false;
  };

  const fail = (
    code: SlidePatchOutputErrorCode,
    message: string,
    raw = buffer,
    preserveBuffer = false,
  ) => {
    const error: SlidePatchOutputError = {
      slideId: idFromText(raw, 'slideId'),
      patchId: idFromText(raw, 'patchId'),
      code,
      message,
    };
    if (!preserveBuffer) reset();
    handlers.onError(error);
  };

  const parse = (raw: string) => {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      fail('malformed_json', 'SlidePatch output contains malformed JSON.', raw, true);
      return;
    }
    if (
      !isRecord(value) ||
      typeof value.slideId !== 'string' ||
      !value.slideId ||
      !isRecord(value.patch)
    ) {
      fail(
        'invalid_envelope',
        'SlidePatch output must contain slideId and a patch object.',
        raw,
        true,
      );
      return;
    }
    handlers.onPatch(value.slideId, value.patch as SlidePatch);
  };

  const consume = (final: boolean) => {
    while (true) {
      if (!active) {
        const open = buffer.indexOf(SLIDE_PATCH_OPEN_TAG);
        if (open >= 0) {
          buffer = buffer.slice(open + SLIDE_PATCH_OPEN_TAG.length);
          active = true;
          continue;
        }
        const keep = partialOpenTagSuffix(buffer);
        if (final) {
          if (keep) fail('interrupted', 'SlidePatch output ended inside the opening tag.');
          else reset();
          return;
        }
        buffer = keep ? buffer.slice(-keep) : '';
        return;
      }

      if (buffer.length > MAX_OUTPUT_CHARS) {
        fail('too_large', 'SlidePatch output exceeded the size limit.');
        return;
      }
      const close = findCloseTag(buffer);
      if (close >= 0) {
        const raw = buffer.slice(0, close);
        buffer = buffer.slice(close + SLIDE_PATCH_CLOSE_TAG.length);
        active = false;
        parse(raw);
        continue;
      }
      if (final) {
        fail('interrupted', 'SlidePatch output ended before the closing tag.');
        return;
      }
      return;
    }
  };

  return {
    push(text: string) {
      if (!text) return;
      buffer += text;
      consume(false);
    },
    finish() {
      consume(true);
    },
  };
}

export function parseSlidePatchOutput(text: string, handlers: SlidePatchOutputHandlers): void {
  const parser = createSlidePatchOutputParser(handlers);
  parser.push(text);
  parser.finish();
}

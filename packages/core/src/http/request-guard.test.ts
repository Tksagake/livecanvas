import { describe, expect, it } from 'vitest';
import { isLoopbackRequest, validateMutationRequest } from './request-guard.ts';

describe('validateMutationRequest', () => {
  function makeReq(
    headers: Record<string, string | undefined>,
    opts: { encrypted?: boolean } = {},
  ) {
    return {
      headers,
      socket: { encrypted: opts.encrypted ?? false },
    } as unknown as Parameters<typeof validateMutationRequest>[0];
  }

  it('accepts same-origin JSON mutation requests', () => {
    const req = makeReq({
      host: 'localhost:5173',
      origin: 'http://localhost:5173',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    });
    expect(validateMutationRequest(req, { requireJsonBody: true })).toEqual({ ok: true });
  });

  it('does not trust forwarded host headers to establish a trusted origin', () => {
    const req = makeReq({
      host: '127.0.0.1:5173',
      origin: 'https://slides.example.dev',
      'x-forwarded-host': 'slides.example.dev',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json; charset=utf-8',
    });
    expect(validateMutationRequest(req, { requireJsonBody: true })).toEqual({
      ok: false,
      status: 403,
      error: 'origin mismatch',
    });
  });

  it('rejects attacker-controlled DNS names even when the socket is loopback', () => {
    const req = makeReq({
      host: 'attacker.example:5173',
      origin: 'http://attacker.example:5173',
      'content-type': 'application/json',
    });
    expect(validateMutationRequest(req, { requireJsonBody: true })).toEqual({
      ok: false,
      status: 403,
      error: 'host must be a loopback hostname',
    });
  });

  it('rejects non-JSON mutation bodies when required', () => {
    const req = makeReq({
      host: 'localhost:5173',
      origin: 'http://localhost:5173',
      'content-type': 'text/plain',
    });
    expect(validateMutationRequest(req, { requireJsonBody: true })).toEqual({
      ok: false,
      status: 415,
      error: 'content-type must be application/json',
    });
  });

  it('rejects cross-site browser requests', () => {
    const req = makeReq({
      host: 'localhost:5173',
      origin: 'http://localhost:5173',
      'sec-fetch-site': 'cross-site',
    });
    expect(validateMutationRequest(req)).toEqual({
      ok: false,
      status: 403,
      error: 'cross-site request blocked',
    });
  });

  it('rejects opaque origin values', () => {
    const req = makeReq({
      host: 'localhost:5173',
      origin: 'null',
    });
    expect(validateMutationRequest(req)).toEqual({
      ok: false,
      status: 403,
      error: 'opaque origin is not allowed',
    });
  });

  it('rejects mismatched origin/host combinations', () => {
    const req = makeReq({
      host: 'localhost:5173',
      origin: 'http://evil.example',
    });
    expect(validateMutationRequest(req)).toEqual({
      ok: false,
      status: 403,
      error: 'origin mismatch',
    });
  });

  it('rejects malformed JSON content types', () => {
    const req = makeReq({
      host: 'localhost:5173',
      origin: 'http://localhost:5173',
      'content-type': 'application/jsonp',
    });
    expect(validateMutationRequest(req, { requireJsonBody: true })).toMatchObject({
      ok: false,
      status: 415,
    });
  });

  it('allows trusted requests even when origin is missing', () => {
    const req = makeReq({
      host: 'localhost:5173',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    });
    expect(validateMutationRequest(req, { requireJsonBody: true })).toEqual({ ok: true });
  });
});

describe('isLoopbackRequest', () => {
  const from = (remoteAddress: string | undefined) =>
    ({ socket: { remoteAddress } }) as unknown as Parameters<typeof isLoopbackRequest>[0];

  it('accepts only this machine', () => {
    expect(isLoopbackRequest(from('127.0.0.1'))).toBe(true);
    expect(isLoopbackRequest(from('::1'))).toBe(true);
    expect(isLoopbackRequest(from('::ffff:127.0.0.1'))).toBe(true);
    expect(isLoopbackRequest(from('192.168.1.20'))).toBe(false);
    expect(isLoopbackRequest(from('::ffff:10.0.0.4'))).toBe(false);
    expect(isLoopbackRequest(from(undefined))).toBe(false);
  });
});

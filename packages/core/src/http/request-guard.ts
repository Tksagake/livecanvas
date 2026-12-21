import type { Connect } from 'vite';

type MutationRequestValidationResult = { ok: true } | { ok: false; status: number; error: string };

function headerValue(req: Connect.IncomingMessage, name: string): string | null {
  const raw = req.headers[name.toLowerCase()];
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? null;
}

function normalizedOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function isLoopbackHost(hostHeader: string): boolean {
  try {
    const hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
    return hostname === 'localhost'
      || hostname === '127.0.0.1'
      || hostname === '[::1]'
      || hostname === '::1';
  } catch {
    return false;
  }
}

export function validateMutationRequest(
  req: Connect.IncomingMessage,
  opts: { requireJsonBody?: boolean } = {},
): MutationRequestValidationResult {
  if (opts.requireJsonBody) {
    const contentType = headerValue(req, 'content-type')?.toLowerCase();
    if (!contentType || !/^application\/json(?:\s*;|\s*$)/.test(contentType)) {
      return { ok: false, status: 415, error: 'content-type must be application/json' };
    }
  }

  const fetchSite = headerValue(req, 'sec-fetch-site')?.toLowerCase();
  if (fetchSite === 'cross-site') {
    return { ok: false, status: 403, error: 'cross-site request blocked' };
  }

  // This adapter is intentionally loopback-only. Never trust Host or
  // X-Forwarded-Host to establish a trusted origin: a DNS-rebinding hostname
  // can resolve to loopback while still being controlled by an attacker.
  const host = headerValue(req, 'host');
  if (!host || !isLoopbackHost(host)) {
    return { ok: false, status: 403, error: 'host must be a loopback hostname' };
  }

  const originRaw = headerValue(req, 'origin');
  if (!originRaw) return { ok: true };
  if (originRaw.toLowerCase() === 'null') {
    return { ok: false, status: 403, error: 'opaque origin is not allowed' };
  }

  const actualOrigin = normalizedOrigin(originRaw);
  if (!actualOrigin) return { ok: false, status: 403, error: 'invalid origin header' };

  const encrypted = 'encrypted' in req.socket && Boolean(req.socket.encrypted);
  const expectedOrigin = normalizedOrigin(`${encrypted ? 'https' : 'http'}://${host}`);
  if (!expectedOrigin || actualOrigin !== expectedOrigin) {
    return { ok: false, status: 403, error: 'origin mismatch' };
  }

  return { ok: true };
}

export function isLoopbackRequest(req: Connect.IncomingMessage): boolean {
  const address = req.socket.remoteAddress ?? '';
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
}

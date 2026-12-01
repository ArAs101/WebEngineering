import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';

// Cache-Control policies of the bear API
export const CachePolicy = {
  // Same answer for every user: any cache may keep it for 60 s, then serve it stale for 5 min while revalidating.
  shared: 'public, max-age=60, stale-while-revalidate=300',
  // Personalised (canDelete): only the browser may keep it, and it must revalidate before every reuse.
  personal: 'private, no-cache',
  // Session data, writes and errors: no cache may store them.
  none: 'private, no-store',
} as const;

export function etagFor(payload: string | Buffer): string {
  return `"${createHash('sha1').update(payload).digest('base64url')}"`;
}

// If-None-Match uses the weak comparison (RFC 9110, 13.1.2): W/ is ignored.
export function matchesIfNoneMatch(
  header: string | undefined,
  etag: string
): boolean {
  if (header === undefined) return false;
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, '');
  return header
    .split(',')
    .some((tag) => tag.trim() === '*' || opaque(tag) === opaque(etag));
}

// A shared copy must not be reused for another Origin (CORS headers differ).
function appendVary(reply: FastifyReply, field: string): void {
  const current = reply.getHeader('vary');
  const fields =
    current === undefined
      ? []
      : String(current)
          .split(',')
          .map((item) => item.trim().toLowerCase());
  if (fields.includes('*') || fields.includes(field.toLowerCase())) return;
  void reply.header(
    'vary',
    current === undefined ? field : `${String(current)}, ${field}`
  );
}

/**
 * Adds HTTP caching to every route of the current plugin scope.
 * Successful GET/HEAD responses get `readPolicy` and an ETag derived from the
 * serialized body, and a matching If-None-Match is answered with 304.
 * Writes, errors and responses that set a cookie get `private, no-store`.
 */
export function addHttpCaching(app: FastifyInstance, readPolicy: string): void {
  app.addHook('onSend', async (request, reply, payload) => {
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    if (!isRead || reply.statusCode !== 200 || reply.hasHeader('set-cookie')) {
      void reply.header('cache-control', CachePolicy.none);
      return payload;
    }

    void reply.header('cache-control', readPolicy);
    if (readPolicy.startsWith('public')) appendVary(reply, 'Origin');
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) {
      return payload;
    }

    // Derived from the body: any change in the data yields a new ETag.
    const etag = etagFor(payload);
    void reply.header('etag', etag);
    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
      void reply.code(304);
      return ''; // no body: the client reuses its stored copy
    }
    return payload;
  });
}

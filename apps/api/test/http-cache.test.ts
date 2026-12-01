import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { MemoryStore } from '@fastify/session';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { matchesIfNoneMatch } from '../src/http-cache.js';
import type { BearRepository } from '../src/repositories/bear-repository.js';
import { BearSchema, type Bear } from '../src/schemas/bear.js';
import { createReportComment } from '../src/services/report-comment.js';
import {
  createMemoryCommentRepository,
  createMemoryUserRepository,
} from './memory-repositories.js';

const fixture = BearSchema.array().parse(
  JSON.parse(
    await readFile(new URL('../scripts/bears.json', import.meta.url), 'utf8')
  )
);

const SHARED = 'public, max-age=60, stale-while-revalidate=300';

// A repository whose data the test can change, to watch the ETag change.
function mutableBears(initial: Bear[]) {
  let data = initial;
  const repository: BearRepository = {
    list: () => Promise.resolve(data),
    findById: (id) =>
      Promise.resolve(data.find((bear) => bear.id === id) ?? null),
  };
  return {
    repository,
    replace: (next: Bear[]) => {
      data = next;
    },
  };
}

async function testApp(bears: BearRepository): Promise<FastifyInstance> {
  const comments = createMemoryCommentRepository();
  return await buildApp({
    session: {
      secret: randomBytes(32).toString('hex'),
      secure: false,
      store: new MemoryStore(),
    },
    bears,
    comments,
    users: createMemoryUserRepository(),
    reportComment: createReportComment((operation) => operation(comments)),
    checkDatabase: () => Promise.resolve(),
    logger: false,
  });
}

test('If-None-Match uses the weak comparison and accepts lists and *', () => {
  assert.equal(matchesIfNoneMatch(undefined, '"a"'), false);
  assert.equal(matchesIfNoneMatch('"a"', '"a"'), true);
  assert.equal(matchesIfNoneMatch('W/"a"', '"a"'), true);
  assert.equal(matchesIfNoneMatch('"x", "a"', '"a"'), true);
  assert.equal(matchesIfNoneMatch('*', '"a"'), true);
  assert.equal(matchesIfNoneMatch('"b"', '"a"'), false);
});

test('bear routes send a public policy, an ETag and 304 for a matching If-None-Match', async (t) => {
  const bears = mutableBears(fixture);
  const app = await testApp(bears.repository);
  t.after(() => app.close());

  for (const url of ['/api/bears', '/api/bears/ursus-arctos']) {
    const first = await app.inject(url);
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers['cache-control'], SHARED);
    assert.match(String(first.headers.vary), /origin/i);
    const etag = String(first.headers.etag);
    assert.match(etag, /^"[\w-]+"$/);

    const repeat = await app.inject({
      url,
      headers: { 'if-none-match': etag },
    });
    assert.equal(repeat.statusCode, 304);
    assert.equal(repeat.body, '');
    assert.equal(repeat.headers.etag, etag);
    assert.equal(repeat.headers['cache-control'], SHARED);

    const stale = await app.inject({
      url,
      headers: { 'if-none-match': '"outdated"' },
    });
    assert.equal(stale.statusCode, 200);
    assert.equal(stale.headers.etag, etag);
  }

  // A data change produces a new ETag, so the old one no longer matches.
  const before = await app.inject('/api/bears');
  const oldEtag = String(before.headers.etag);
  bears.replace(
    fixture.map((bear) =>
      bear.id === 'ursus-arctos' ? { ...bear, range: 'Changed range' } : bear
    )
  );
  const after = await app.inject({
    url: '/api/bears',
    headers: { 'if-none-match': oldEtag },
  });
  assert.equal(after.statusCode, 200);
  assert.notEqual(after.headers.etag, oldEtag);

  // Errors are never stored.
  const missing = await app.inject('/api/bears/unknown-bear');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.headers['cache-control'], 'private, no-store');
  assert.equal(missing.headers.etag, undefined);
});

test('responses behind a login are never stored by a shared cache', async (t) => {
  const app = await testApp(mutableBears(fixture).repository);
  t.after(() => app.close());

  const account = { email: 'cache@example.test', password: 'a long password' };
  const register = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: account,
  });
  assert.equal(register.statusCode, 201);
  assert.equal(register.headers['cache-control'], 'private, no-store');

  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: account,
  });
  assert.equal(login.statusCode, 200);
  assert.equal(login.headers['cache-control'], 'private, no-store');
  const cookie = String(login.headers['set-cookie']).split(';')[0];

  const me = await app.inject({ url: '/api/auth/me', headers: { cookie } });
  assert.equal(me.statusCode, 200);
  assert.equal(me.headers['cache-control'], 'private, no-store');

  const path = '/api/bears/ursus-arctos/comments';
  const post = await app.inject({
    method: 'POST',
    url: path,
    headers: { cookie },
    payload: { author: 'Cache', text: 'Not for a CDN.' },
  });
  assert.equal(post.statusCode, 201);
  assert.equal(post.headers['cache-control'], 'private, no-store');
  assert.equal(post.headers.etag, undefined);

  // The comment list is personalised (canDelete): browser only, revalidated.
  const list = await app.inject({ url: path, headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.headers['cache-control'], 'private, no-cache');
  const etag = String(list.headers.etag);
  const repeat = await app.inject({
    url: path,
    headers: { cookie, 'if-none-match': etag },
  });
  assert.equal(repeat.statusCode, 304);

  // Another viewer sees canDelete=false, so the body and the ETag differ.
  const anonymous = await app.inject({
    url: path,
    headers: { 'if-none-match': etag },
  });
  assert.equal(anonymous.statusCode, 200);
  assert.notEqual(anonymous.headers.etag, etag);

  const remove = await app.inject({
    method: 'DELETE',
    url: `/api/comments/${String(post.json().id)}`,
    headers: { cookie },
  });
  assert.equal(remove.statusCode, 204);
  assert.equal(remove.headers['cache-control'], 'private, no-store');
});
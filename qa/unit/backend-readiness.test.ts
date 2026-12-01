import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { clientIp, settings } from '../../server/src/app.ts';
import { validate } from '../../server/src/validation.ts';
import { DomainError } from '../../server/src/errors.ts';

test('proxy admission trusts platform headers only on Vercel', () => {
  const headers = {'x-vercel-forwarded-for':'203.0.113.1, 10.0.0.1', 'x-real-ip':'203.0.113.2', 'x-forwarded-for':'203.0.113.3'};
  assert.equal(clientIp('127.0.0.1', headers, false), '127.0.0.1');
  assert.equal(clientIp('127.0.0.1', headers, true), '203.0.113.1');
  assert.equal(clientIp('127.0.0.1', {'x-vercel-forwarded-for':'bad', 'x-real-ip':'::1'}, true), '::1');
  assert.equal(clientIp('127.0.0.1', {'x-forwarded-for':'203.0.113.3'}, true), '127.0.0.1');
});

test('default local origins include preview; explicit origins remain restricted', () => {
  const local = settings({REDIS_URL:'redis://localhost:6379'});
  for (const host of ['localhost', '127.0.0.1']) for (const port of [4173,5173]) assert.ok(local.origins.has(`http://${host}:${port}`));
  assert.deepEqual([...settings({REDIS_URL:'redis://localhost:6379', APP_ORIGIN:'http://localhost:4173'}).origins], ['http://localhost:4173']);
});

test('malformed resume credentials return non-retryable UNAUTHORIZED', () => {
  for (const token of ['', 'broken', null, 42]) assert.throws(() => validate('SESSION_RESUME', {protocolVersion:1, requestId:randomUUID(), roomCode:'ABCDEFGH', token}), (e: unknown) => e instanceof DomainError && e.code === 'UNAUTHORIZED' && !e.retryable);
});

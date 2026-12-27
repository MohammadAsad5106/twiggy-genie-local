import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { classifyError, formatZodError, HttpError, isPlainObject } from '../../src/errors.js';

test('HttpError preserves status, message, and cause', () => {
  const cause = new Error('root');
  const err = new HttpError(409, 'conflict', { cause });
  assert.equal(err.status, 409);
  assert.equal(err.message, 'conflict');
  assert.equal(err.name, 'HttpError');
  assert.equal(err.cause, cause);
});

test('isPlainObject and formatZodError validate structured inputs cleanly', () => {
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject('str'), false);

  const schema = z.object({ quantity: z.number().int().min(1) });
  const parsed = schema.safeParse({ quantity: 0 });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.match(formatZodError(parsed.error), /quantity:/);
  }
});

test('classifyError maps HttpError, ZodError, and unexpected failures for both runtimes', () => {
  assert.deepEqual(classifyError(new HttpError(409, 'conflict')), {
    status: 409,
    message: 'conflict',
    detail: null,
  });

  const parsed = z.object({ city: z.string() }).safeParse({ city: 42 });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    const classified = classifyError(parsed.error);
    assert.equal(classified.status, 400);
    assert.match(classified.message, /city:/);
    assert.equal(classified.detail, null);
  }

  assert.deepEqual(classifyError(new Error('connection reset')), {
    status: 500,
    message: 'Internal server error',
    detail: 'connection reset',
  });
  assert.deepEqual(classifyError('boom'), {
    status: 500,
    message: 'Internal server error',
    detail: 'boom',
  });
});

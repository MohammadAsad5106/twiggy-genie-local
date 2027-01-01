import test from 'node:test';
import assert from 'node:assert/strict';
import { sseEmitter } from '../../src/app/sse-emitter.js';

test('sseEmitter frames every event as event/data pairs', () => {
  const chunks: string[] = [];
  const stream = sseEmitter(chunk => {
    chunks.push(chunk);
  });

  stream('text', 'Finding dosa');
  stream('done', {});

  assert.deepEqual(chunks, [
    'event: text\ndata: "Finding dosa"\n\n',
    'event: done\ndata: {}\n\n',
  ]);
});

test('sseEmitter runs the first-event hook once, before the first frame', () => {
  const order: string[] = [];
  const stream = sseEmitter(
    chunk => {
      order.push(`write:${chunk.split('\n', 1)[0]}`);
    },
    { onFirstEvent: () => order.push('ready') },
  );

  stream('notice', 'one');
  stream('notice', 'two');

  assert.deepEqual(order, ['ready', 'write:event: notice', 'write:event: notice']);
});

test('sseEmitter returns whatever the writer returns', () => {
  const stream = sseEmitter(chunk => chunk.length);
  assert.equal(stream('review_cancelled', {}), 'event: review_cancelled\ndata: {}\n\n'.length);
});

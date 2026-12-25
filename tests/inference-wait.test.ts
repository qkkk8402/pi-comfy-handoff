import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import assert from 'node:assert/strict';
import test from 'node:test';
import { InferenceWait } from '../src/inference-wait.js';

test('inference waiting is opt-in, bounded, and disconnect and release clean up listeners', async () => {
  const responses = Array.from({ length: 9 }, () => new EventEmitter() as ServerResponse);
  assert.equal(new InferenceWait('0').park(responses[0]!), undefined);
  assert.throws(() => new InferenceWait('-1'));
  const queue = new InferenceWait('5000');
  const waits = responses.map(res => queue.park(res));
  assert.equal(queue.size, 8);
  assert.equal(waits[8], undefined);
  responses[0]!.emit('close');
  await waits[0];
  assert.equal(queue.size, 7);
  queue.release();
  await Promise.all(waits);
  assert.equal(queue.size, 0);
  for (const res of responses) assert.equal(res.listenerCount('close'), 0);
});

test('a parked request is released when its deadline passes', async () => {
  const queue = new InferenceWait('5');
  await queue.park(new EventEmitter() as ServerResponse);
  assert.equal(queue.size, 0);
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createServerCleanup } from '../src/server/serverCleanup.js';

describe('Server cleanup ordering', () => {
  it('stops the queue before sweeping and closing browsers, once across repeated signals', async () => {
    const order: string[] = [];
    const cleanup = createServerCleanup([
      async () => { order.push('queue'); },
      async () => { order.push('proof'); },
      () => { order.push('otp'); },
      async () => { order.push('sweep'); },
      async () => { order.push('browsers'); },
    ]);

    await Promise.all([cleanup(), cleanup()]);

    assert.deepEqual(order, ['queue', 'proof', 'otp', 'sweep', 'browsers']);
  });
});

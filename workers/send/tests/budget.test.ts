// Resource budget: what one batch of 50 emails costs D1. A change that makes sending dearer fails
// here; a change that makes it cheaper should lower the numbers.
import { env } from 'cloudflare:test';
import { handleSendMessage, startBroadcast } from '@swarm/engine';
import { expect, it } from 'vitest';
import { costOf, overBudget } from '../../../scripts/lib/d1-meter';
import { completeRamp, config, context, drain, seedChannel, seedDispatch } from './harness';

it('keeps a batch of 50 emails within its D1 budget', async () => {
  const { channelId } = await seedChannel({ members: 100 });
  await completeRamp(channelId);
  const { ctx, queue, mail } = context();
  const dispatch = await seedDispatch(channelId);
  await startBroadcast(env.DB, queue, config, {
    dispatch,
    operatorId: null,
    allowHtmlBlocks: false,
  });
  // Run everything up to the first batch, then measure that batch on its own.
  while (queue.items[0] && queue.items[0].body.type !== 'batch') {
    const next = queue.items.shift()!;
    await handleSendMessage(ctx, next.body, { attempts: 1 });
  }
  const batch = queue.items.shift()!;
  expect(batch.body).toMatchObject({ type: 'batch' });
  const cost = await costOf(env.DB, (db) =>
    handleSendMessage({ ...ctx, db }, batch.body, { attempts: 1 }),
  );
  expect(mail.sent).toHaveLength(50);
  expect(overBudget(cost, { trips: 18, rowsRead: 1300, rowsWritten: 700 })).toEqual([]);
  await drain(ctx, queue);
});

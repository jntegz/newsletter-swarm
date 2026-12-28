// A batch goes out in rounds, and each round is recorded as soon as the mail service answers. What
// comes back early (a bounce, a click) then finds its Delivery, and a worker that dies mid-batch
// leaves nobody looking unsent who was mailed.
import { env } from 'cloudflare:test';
import {
  CLAIM_TIMEOUT_MS,
  handleSendMessage,
  startBroadcast,
  type SendMessage,
} from '@swarm/engine';
import { MailProviderError, ResendError, type MailAdapter, type OutgoingMail } from '@swarm/mail';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import {
  broadcastRow,
  CaptureMail,
  completeRamp,
  config,
  context,
  count,
  drain,
  seedChannel,
  seedDispatch,
} from './harness';

/** A Broadcast to `members` people, stopped just before its first batch. */
async function untilBatch(mail: CaptureMail, members: number) {
  const { channelId } = await seedChannel({ members });
  await completeRamp(channelId);
  const run = context(mail);
  const { broadcastId } = await startBroadcast(env.DB, run.queue, config, {
    dispatch: await seedDispatch(channelId),
    operatorId: null,
    allowHtmlBlocks: false,
  });
  while (run.queue.items[0]!.body.type !== 'batch') {
    await handleSendMessage(run.ctx, run.queue.items.shift()!.body, { attempts: 1 });
  }
  return { ...run, broadcastId, channelId };
}

const recorded = (broadcastId: string) =>
  count('SELECT count(*) AS n FROM deliveries WHERE broadcast_id = ?1', broadcastId);

const withStatus = (broadcastId: string, status: string) =>
  count(
    'SELECT count(*) AS n FROM broadcast_recipients WHERE broadcast_id = ?1 AND status = ?2',
    broadcastId,
    status,
  );

/** The test database, with each `batch` going through `around`. */
const withBatch = (around: (write: () => Promise<D1Result[]>) => Promise<D1Result[]>): D1Database =>
  new Proxy(env.DB, {
    get(target, key) {
      if (key === 'batch') {
        return (statements: D1PreparedStatement[]) => around(() => target.batch(statements));
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? (value.bind(target) as unknown) : value;
    },
  });

/** A service with a request for many, which records each request's size. */
class BatchMail extends CaptureMail {
  readonly maxBatch = 50;
  readonly maxConcurrency = 8;
  readonly requests: number[] = [];
  singles = 0;
  /** Refuses or fails the whole request. */
  refuse: ((mails: OutgoingMail[]) => Error | null) | null = null;
  /** The answer for one message of an accepted request. */
  answer: ((mail: OutgoingMail) => MailProviderError | null) | null = null;

  override async send(mail: OutgoingMail) {
    this.singles++;
    return super.send(mail);
  }

  async sendMany(mails: OutgoingMail[]): ReturnType<NonNullable<MailAdapter['sendMany']>> {
    this.requests.push(mails.length);
    const refused = this.refuse?.(mails);
    if (refused) throw refused;
    return mails.map((mail) => {
      const error = this.answer?.(mail);
      if (error) return error;
      this.sent.push(mail);
      return { messageId: `many-${mail.messageId}` };
    });
  }
}

describe('rounds', () => {
  it('regression: the first emails are recorded while the rest of the batch is still going out', async () => {
    const mail = new CaptureMail();
    const seen: number[] = [];
    let broadcastId = '';
    const send = mail.send.bind(mail);
    mail.send = async (message) => {
      // The third round starts: the first has been answered and written.
      if (mail.sent.length === 20) seen.push(await recorded(broadcastId));
      return send(message);
    };
    const run = await untilBatch(mail, 50);
    broadcastId = run.broadcastId;
    await drain(run.ctx, run.queue);
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(10);
    expect(await broadcastRow(broadcastId)).toMatchObject({ status: 'sent', sent_count: 50 });
  });

  it('regression: a worker that dies mid-batch mails nobody a second time', async () => {
    const mail = new CaptureMail();
    const run = await untilBatch(mail, 50);
    const batch = run.queue.items.shift()!.body;
    // The database goes away for good after the second round: what a killed worker looks like.
    let writes = 0;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'batch') {
          return (statements: D1PreparedStatement[]) => {
            if (mail.sent.length >= 30) return Promise.reject(new Error('worker died'));
            writes++;
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    await expect(handleSendMessage({ ...run.ctx, db }, batch, { attempts: 1 })).rejects.toThrow(
      'worker died',
    );
    expect(writes).toBeGreaterThan(0);
    expect(await recorded(run.broadcastId)).toBeGreaterThanOrEqual(10);
    expect(await withStatus(run.broadcastId, 'sent')).toBe(await recorded(run.broadcastId));

    // Ten minutes on, the claims run out and the batch is handed out again.
    const before = new Set(
      (
        await env.DB.prepare('SELECT email FROM deliveries WHERE broadcast_id = ?1')
          .bind(run.broadcastId)
          .all<{ email: string }>()
      ).results.map((row) => row.email),
    );
    const again = new CaptureMail();
    const later = Date.now() + 11 * 60_000;
    await handleSendMessage(
      { ...run.ctx, mail: again, now: () => later },
      { ...batch },
      { attempts: 1 },
    );
    expect(again.sent.filter((m) => before.has(m.to))).toEqual([]);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ status: 'sent', sent_count: 50 });
  });

  it('a round that could not be recorded is written with the next one, and counted once', async () => {
    const mail = new CaptureMail();
    const run = await untilBatch(mail, 50);
    let failures = 0;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            const result = await target.batch(statements);
            // The write went through, but its answer was lost.
            if (mail.sent.length >= 10 && failures++ < 2) {
              throw new Error('D1_ERROR: Network connection lost.');
            }
            return result;
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    await handleSendMessage({ ...run.ctx, db }, run.queue.items.shift()!.body, { attempts: 1 });
    expect(failures).toBeGreaterThan(1);
    expect(await recorded(run.broadcastId)).toBe(50);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ status: 'sent', sent_count: 50 });
  });

  it('regression: a Member deleted while their batch goes out does not lose the others', async () => {
    const mail = new CaptureMail();
    const run = await untilBatch(mail, 20);
    const send = mail.send.bind(mail);
    let deleted = '';
    mail.send = async (message) => {
      if (!deleted) {
        deleted = message.to;
        await env.DB.prepare('DELETE FROM members WHERE email = ?1').bind(message.to).run();
      }
      return send(message);
    };
    await drain(run.ctx, run.queue);
    expect(mail.sent).toHaveLength(20);
    expect(await recorded(run.broadcastId)).toBe(20);
    expect((await broadcastRow(run.broadcastId))?.status).toBe('sent');
  });

  it('regression: someone erased while their email goes out leaves no address behind', async () => {
    const mail = new CaptureMail();
    const run = await untilBatch(mail, 12);
    const send = mail.send.bind(mail);
    let erased = '';
    mail.send = async (message) => {
      if (!erased) {
        erased = message.to;
        await env.DB.prepare('DELETE FROM members WHERE email = ?1').bind(message.to).run();
        // What the service says about it can quote the address too.
        throw new MailProviderError(422, 'refused', `No mailbox ${message.to}`);
      }
      return send(message);
    };
    await drain(run.ctx, run.queue);
    const { results } = await env.DB.prepare(
      `SELECT email, provider_message_id, error, status FROM deliveries
        WHERE broadcast_id = ?1 AND member_id IS NULL`,
    )
      .bind(run.broadcastId)
      .all();
    expect(results).toEqual([
      { email: 'erased', provider_message_id: null, error: null, status: 'failed' },
    ]);
    const all = await env.DB.prepare('SELECT * FROM deliveries WHERE broadcast_id = ?1')
      .bind(run.broadcastId)
      .all();
    expect(all.results).toHaveLength(12);
    expect(JSON.stringify(all.results)).not.toContain(erased);
  });

  it('regression: a round written again after one of its Members was deleted loses nobody', async () => {
    const mail = new CaptureMail();
    const run = await untilBatch(mail, 20);
    let lost = false;
    const db = withBatch(async (write) => {
      const result = await write();
      if (mail.sent.length >= 10 && !lost) {
        lost = true;
        // The write went through but its answer was lost, and then someone is deleted.
        await env.DB.prepare('DELETE FROM members WHERE email = ?1').bind(mail.sent[0]!.to).run();
        throw new Error('D1_ERROR: Network connection lost.');
      }
      return result;
    });
    await handleSendMessage({ ...run.ctx, db }, run.queue.items.shift()!.body, { attempts: 1 });
    expect(lost).toBe(true);
    expect(await recorded(run.broadcastId)).toBe(20);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ status: 'sent', sent_count: 20 });
  });

  it('regression: what went out is recorded when making a later email fails, so nobody gets two', async () => {
    const mail = new CaptureMail();
    const run = await untilBatch(mail, 20);
    const batch = run.queue.items.shift()!.body;
    // The first round goes out, writing it fails once, and the second round can't be made.
    let failures = 0;
    const db = withBatch((write) => {
      if (mail.sent.length >= 10 && failures++ === 0) {
        return Promise.reject(new Error('D1_ERROR: database is locked'));
      }
      return write();
    });
    const links = config.memberLinks!;
    const memberLinks = Object.assign(Object.create(links) as typeof links, {
      memberToken: (...args: Parameters<typeof links.memberToken>) =>
        mail.sent.length >= 10
          ? Promise.reject(new Error('could not sign'))
          : links.memberToken(...args),
    });
    await expect(
      handleSendMessage({ ...run.ctx, db, config: { ...config, memberLinks } }, batch, {
        attempts: 1,
      }),
    ).rejects.toThrow('could not sign');
    expect(failures).toBeGreaterThan(1);
    expect(mail.sent).toHaveLength(10);
    expect(await recorded(run.broadcastId)).toBe(10);
    expect(await withStatus(run.broadcastId, 'sent')).toBe(10);

    // Ten minutes on, the claims run out and only the others are mailed.
    const again = new CaptureMail();
    const later = Date.now() + 11 * 60_000;
    await handleSendMessage({ ...run.ctx, mail: again, now: () => later }, batch, { attempts: 1 });
    const first = new Set(mail.sent.map((m) => m.to));
    expect(again.sent).toHaveLength(10);
    expect(again.sent.filter((m) => first.has(m.to))).toEqual([]);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ status: 'sent', sent_count: 20 });
  });
});

describe('a mail service that takes minutes to answer', () => {
  afterEach(() => vi.restoreAllMocks());

  const MINUTE = 60_000;

  /** Real time, plus the minutes a slow service takes to answer each round. */
  function slowRounds(minutes: number, onAnswer: () => Promise<unknown> = async () => undefined) {
    const real = Date.now.bind(Date);
    let passed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + passed);
    const start = Date.now();
    const rounds: number[] = [];
    let round: Promise<unknown> | null = null;
    return {
      /** When each round started, and the time now, in minutes since the start. */
      rounds,
      elapsed: () => (Date.now() - start) / MINUTE,
      /** Answers everyone in a round together. */
      answer: () =>
        (round ??= (async () => {
          rounds.push((Date.now() - start) / MINUTE);
          await new Promise((resolve) => setTimeout(resolve, 5));
          passed += minutes * MINUTE;
          round = null;
          await onAnswer();
        })()),
    };
  }

  it('regression: a batch hands back whoever it has no time for, so nobody is mailed twice', async () => {
    const mail = new CaptureMail();
    const run = await untilBatch(mail, 50);
    const batch = run.queue.items.shift()!.body;
    // Another worker is given the same batch once its claim has run out.
    let other = false;
    const slow = slowRounds(3, async () => {
      if (other || slow.elapsed() * MINUTE <= CLAIM_TIMEOUT_MS) return;
      other = true;
      await handleSendMessage({ ...run.ctx, mail: second }, batch, { attempts: 1 });
    });
    const second = new CaptureMail();
    const send = mail.send.bind(mail);
    mail.send = async (message) => {
      await slow.answer();
      return send(message);
    };
    await handleSendMessage(run.ctx, batch, { attempts: 1 });
    expect(second.sent).toEqual([]);
    expect(slow.elapsed()).toBeLessThan(10);
    expect(mail.sent.length).toBeGreaterThanOrEqual(20);

    // The others are pending again and on the queue, for right away.
    const left = 50 - mail.sent.length;
    expect(left).toBeGreaterThan(0);
    expect(await withStatus(run.broadcastId, 'sent')).toBe(50 - left);
    expect(await withStatus(run.broadcastId, 'pending')).toBe(left);
    expect(run.queue.items).toMatchObject([{ body: { type: 'batch' }, delaySeconds: 1 }]);
    await drain(run.ctx, run.queue);
    expect(mail.sent).toHaveLength(50);
    expect(new Set(mail.sent.map((m) => m.to)).size).toBe(50);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ status: 'sent', sent_count: 50 });
  });

  it('regression: the messages of one consumer run share the time Cloudflare gives it', async () => {
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(await untilBatch(new CaptureMail(), 30));
    const sent: string[] = [];
    const slow = slowRounds(3);
    const mailbox = {
      put: async (_key: string, body: string) => {
        await slow.answer();
        sent.push((JSON.parse(body) as OutgoingMail).to);
      },
    };
    const queued: SendMessage[] = [];
    const acked: string[] = [];
    const message = (body: SendMessage, id: string) => ({
      id,
      body,
      attempts: 1,
      timestamp: new Date(),
      ack: () => acked.push(id),
      retry: () => undefined,
    });
    await worker.queue(
      {
        queue: 'send',
        messages: runs.map((run, i) => message(run.queue.items.shift()!.body, `${i}`)),
      } as unknown as MessageBatch<SendMessage>,
      {
        ...env,
        DEV_MAILBOX: mailbox,
        SEND_QUEUE: { send: async (body: SendMessage) => void queued.push(body) },
      },
    );
    // Cloudflare stops a consumer after 15 minutes; a round it started then would go unrecorded.
    expect(slow.elapsed()).toBeLessThan(15);
    expect(slow.rounds.length).toBeGreaterThanOrEqual(4);
    expect(acked).toEqual(['0', '1', '2']);
    expect(await recorded(runs[0]!.broadcastId)).toBeGreaterThan(0);
    expect(queued).toHaveLength(3);

    // Whoever is left gets theirs from the messages put back on the queue.
    const rest = new CaptureMail();
    for (const body of queued) {
      await handleSendMessage({ ...runs[0]!.ctx, mail: rest }, body, { attempts: 1 });
    }
    const everyone = [...sent, ...rest.sent.map((m) => m.to)];
    expect(everyone).toHaveLength(90);
    expect(new Set(everyone).size).toBe(90);
  });
});

describe('one request for a whole round', () => {
  it('sends 50 people in one request, each with their own links and Delivery', async () => {
    const mail = new BatchMail();
    const run = await untilBatch(mail, 50);
    await drain(run.ctx, run.queue);
    expect(mail.requests).toEqual([50]);
    expect(mail.singles).toBe(0);
    expect(new Set(mail.sent.map((m) => m.html)).size).toBe(50);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ status: 'sent', sent_count: 50 });
    // Each Delivery carries the id the service gave its own message, which its events name.
    expect(
      await count(
        `SELECT count(*) AS n FROM deliveries
          WHERE broadcast_id = ?1 AND provider_message_id LIKE 'many-' || id || '@%'`,
        run.broadcastId,
      ),
    ).toBe(50);
  });

  it('keeps to a per-second limit: the limit counts emails, so requests get smaller', async () => {
    const mail = new BatchMail();
    const run = await untilBatch(mail, 12);
    const limits = { perSecond: 5, perHour: null, perDay: null, perMonth: null };
    await drain({ ...run.ctx, limits } as typeof run.ctx, run.queue);
    expect(mail.requests).toEqual([5, 5, 2]);
  });

  it('one message the service refuses fails alone; everyone else gets theirs once', async () => {
    const mail = new BatchMail();
    const bad = (m: OutgoingMail) => m.to.startsWith('m7-');
    const refusal = () => new ResendError(422, 'validation_error', 'Invalid `to` field');
    mail.refuse = (mails) => (mails.some(bad) ? refusal() : null);
    mail.fail = (m) => (bad(m) ? refusal() : null);
    const run = await untilBatch(mail, 50);
    await drain(run.ctx, run.queue);
    expect(mail.requests).toEqual([50]);
    expect(mail.singles).toBe(50);
    expect(mail.sent).toHaveLength(49);
    expect(new Set(mail.sent.map((m) => m.to)).size).toBe(49);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({
      status: 'partially_failed',
      sent_count: 49,
      failed_count: 1,
    });
  });

  it('an answer for one message (Postmark) counts for that message only', async () => {
    const mail = new BatchMail();
    mail.answer = (m) =>
      m.to.startsWith('m3-') ? new MailProviderError(422, 'postmark_406', 'Inactive') : null;
    const run = await untilBatch(mail, 10);
    await drain(run.ctx, run.queue);
    expect([mail.requests, mail.singles]).toEqual([[10], 0]);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ sent_count: 9, failed_count: 1 });
  });

  it('a throttled request puts everyone back and goes out later', async () => {
    const mail = new BatchMail();
    mail.refuse = () =>
      mail.requests.length === 1 ? new ResendError(429, 'rate_limit_exceeded', 'slow', 7) : null;
    const run = await untilBatch(mail, 30);
    const { retries } = await drain(run.ctx, run.queue);
    expect(retries).toBe(1);
    expect([mail.requests, mail.singles]).toEqual([[30, 30], 0]);
    expect(await broadcastRow(run.broadcastId)).toMatchObject({ status: 'sent', sent_count: 30 });
  });

  it('a used-up quota makes the send wait with everyone still pending', async () => {
    const mail = new BatchMail();
    mail.refuse = () => new ResendError(429, 'daily_quota_exceeded', 'quota');
    const run = await untilBatch(mail, 30);
    await handleSendMessage(run.ctx, run.queue.items.shift()!.body, { attempts: 1 });
    expect([mail.requests, mail.singles]).toEqual([[30], 0]);
    expect(await withStatus(run.broadcastId, 'pending')).toBe(30);
    expect(
      await count(
        `SELECT count(*) AS n FROM broadcasts WHERE id = ?1 AND waiting_for = 'service_day'`,
        run.broadcastId,
      ),
    ).toBe(1);
  });

  it('a very large email goes out in smaller requests', async () => {
    const mail = new BatchMail();
    const run = await untilBatch(mail, 12);
    await env.DB.prepare('UPDATE broadcasts SET html = html || ?2 WHERE id = ?1')
      .bind(run.broadcastId, `<!-- ${'x'.repeat(900_000)} -->`)
      .run();
    await drain(run.ctx, run.queue);
    expect(mail.requests).toEqual([5, 5, 2]);
  });
});

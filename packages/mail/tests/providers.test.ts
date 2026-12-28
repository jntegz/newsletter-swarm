// What every provider client shares: a time limit on each request, and one request for many emails.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MailgunClient,
  MailgunMail,
  MailProviderError,
  PostmarkClient,
  PostmarkMail,
  ResendClient,
  ResendMail,
  SesClient,
  SesMail,
  type MailAdapter,
  type OutgoingMail,
} from '../src/index';

const mail = (n: number, overrides: Partial<OutgoingMail> = {}): OutgoingMail => ({
  category: 'broadcast',
  from: { name: 'Field Notes', address: 'notes@news.example' },
  to: `reader-${n}@example.org`,
  subject: `Issue ${n}`,
  html: `<p>${n}</p>`,
  text: String(n),
  messageId: `dl_${n}@news.example`,
  headers: { 'List-Unsubscribe': `<https://link.example/u/${n}>` },
  tags: { delivery: `dl_${n}` },
  ...overrides,
});

/** A service that never answers: the request ends only when its signal does. */
const hanging = (count: { calls: number }): typeof fetch =>
  ((_input: unknown, init?: RequestInit) => {
    count.calls++;
    return new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error));
    });
  }) as typeof fetch;

const clients = (
  fetch: typeof globalThis.fetch,
  timeoutMs?: number,
): Record<'ses' | 'resend' | 'mailgun' | 'postmark', MailAdapter> => {
  const limits = { fetch, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  return {
    ses: new SesMail(
      new SesClient({
        region: 'eu-west-1',
        credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-only' },
        configurationSet: 'swarm-test',
        ...limits,
      }),
      'mail.swarm.test',
    ),
    resend: new ResendMail(
      new ResendClient({ apiKey: 're_test_key_123456', region: 'eu-west-1', ...limits }),
      'mail.swarm.test',
    ),
    mailgun: new MailgunMail(
      new MailgunClient({ apiKey: 'test-only-key', region: 'eu', ...limits }),
      'mail.swarm.test',
    ),
    postmark: new PostmarkMail(
      new PostmarkClient({ serverToken: 'server', accountToken: 'account', ...limits }),
      'mail.swarm.test',
    ),
  };
};

describe('a mail service that does not answer', () => {
  for (const name of ['ses', 'resend', 'mailgun', 'postmark'] as const) {
    it(`${name}: gives up after the time limit with a retryable error`, async () => {
      const count = { calls: 0 };
      const client = clients(hanging(count), 20)[name];
      const error = await client.send(mail(1)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MailProviderError);
      expect(error).toMatchObject({
        code: 'timeout',
        retryable: true,
        halting: false,
        quota: null,
      });
      // Only Resend can be asked again without a risk of mailing twice.
      expect(count.calls).toBe(name === 'resend' ? 2 : 1);
    });
  }
});

describe('Resend: a send without a clear answer', () => {
  it('is made again once, unchanged and with the same key', async () => {
    const calls: { key: string | undefined; body: string }[] = [];
    const { resend } = clients((async (_input: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      calls.push({ key: headers['idempotency-key'], body: String(init?.body) });
      if (calls.length === 1) throw new TypeError('Network connection lost.');
      return Response.json({ id: 'em_1' });
    }) as typeof fetch);
    expect(await resend.send(mail(1))).toEqual({ messageId: 'em_1' });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[0]!.key).toBe('dl_1@news.example');
  });

  it('is not made again when Resend answered no', async () => {
    let calls = 0;
    const { resend } = clients((async () => {
      calls++;
      return Response.json({ name: 'validation_error', message: 'no' }, { status: 422 });
    }) as typeof fetch);
    await expect(resend.send(mail(1))).rejects.toMatchObject({ retryable: false });
    expect(calls).toBe(1);
  });
});

describe('Resend: a send whose first request is still running', () => {
  afterEach(() => vi.useRealTimers());

  /** Loses the first answer, then gives these, the last one from then on. */
  const answering = (...answers: (() => Response)[]) => {
    const calls: { key: string | undefined; body: string }[] = [];
    const { resend } = clients((async (_input: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      calls.push({ key: headers['idempotency-key'], body: String(init?.body) });
      if (calls.length === 1) throw new TypeError('Network connection lost.');
      return answers[Math.min(calls.length - 2, answers.length - 1)]!();
    }) as typeof fetch);
    return { calls, resend };
  };
  const refusal = (status: number, name: string) => () =>
    Response.json({ name, message: name }, { status });
  const running = refusal(409, 'concurrent_idempotent_requests');
  const accepted = () => Response.json({ data: [{ id: 'em_1' }, { id: 'em_2' }] });

  it('regression: is asked again until Resend says what became of it, so nobody is mailed twice', async () => {
    vi.useFakeTimers();
    const { calls, resend } = answering(
      running,
      refusal(429, 'rate_limit_exceeded'),
      running,
      accepted,
    );
    const sent = resend.sendMany!([mail(1), mail(2)]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await sent).toEqual([{ messageId: 'em_1' }, { messageId: 'em_2' }]);
    expect(calls).toHaveLength(5);
    // The same request each time: with another key or other links it would be a new email.
    expect(new Set(calls.map((call) => JSON.stringify(call))).size).toBe(1);
  });

  it('is given up after a minute, as a retryable failure', async () => {
    vi.useFakeTimers();
    const { calls, resend } = answering(running);
    const started = Date.now();
    const failed = resend.sendMany!([mail(1), mail(2)]).then(
      () => null,
      (error: unknown) => ({ error, after: Date.now() - started }),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    const { error, after } = (await failed)!;
    expect(error).toMatchObject({ code: 'concurrent_idempotent_requests', retryable: true });
    expect(after).toBeGreaterThan(45_000);
    expect(after).toBeLessThanOrEqual(60_000);
    expect(calls.length).toBeLessThan(12);
  });

  it('is not asked about again once Resend refused it', async () => {
    vi.useFakeTimers();
    const { calls, resend } = answering(running, refusal(422, 'validation_error'));
    const failed = resend.send(mail(1)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await failed).toMatchObject({ status: 422, retryable: false });
    expect(calls).toHaveLength(3);
  });
});

describe('sendMany', () => {
  it('Resend: one request with one key, answers in order', async () => {
    const calls: { url: string; headers: Record<string, string>; body: unknown[] }[] = [];
    const { resend } = clients((async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)) as unknown[],
      });
      // The last email's id is missing: it was accepted all the same.
      return Response.json({ data: [{ id: 'em_1' }, { id: 'em_2' }, {}] });
    }) as typeof fetch);
    expect(await resend.sendMany!([mail(1), mail(2), mail(3)])).toEqual([
      { messageId: 'em_1' },
      { messageId: 'em_2' },
      { messageId: 'dl_3@news.example' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.resend.com/emails/batch');
    expect(calls[0]!.headers['idempotency-key']).toBe('batch/3/dl_1@news.example');
    expect(calls[0]!.body[1]).toEqual({
      from: '"Field Notes" <notes@news.example>',
      to: ['reader-2@example.org'],
      subject: 'Issue 2',
      html: '<p>2</p>',
      text: '2',
      headers: { 'List-Unsubscribe': '<https://link.example/u/2>' },
      tags: [
        { name: 'category', value: 'broadcast' },
        { name: 'delivery', value: 'dl_2' },
      ],
    });
  });

  it('Resend: a refused request throws, so nobody counts as mailed', async () => {
    const { resend } = clients((async () =>
      Response.json(
        { name: 'validation_error', message: 'Invalid `to`' },
        { status: 422 },
      )) as typeof fetch);
    await expect(resend.sendMany!([mail(1), mail(2)])).rejects.toMatchObject({
      status: 422,
      retryable: false,
      halting: false,
    });
  });

  it('Postmark: one request, and an answer for each message on its own', async () => {
    const calls: { url: string; body: Record<string, unknown>[] }[] = [];
    const { postmark } = clients((async (input: unknown, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>[],
      });
      return Response.json([
        { ErrorCode: 0, Message: 'OK', MessageID: 'pm-1', To: 'reader-1@example.org' },
        { ErrorCode: 406, Message: 'You tried to send to an inactive recipient.' },
        { ErrorCode: 405, Message: 'Not allowed to send' },
        { ErrorCode: 412, Message: 'Account is pending approval' },
        { ErrorCode: 0, Message: 'OK' },
      ]);
    }) as typeof fetch);
    const answers = await postmark.sendMany!([1, 2, 3, 4, 5].map((n) => mail(n)));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.postmarkapp.com/email/batch');
    expect(calls[0]!.body[0]).toMatchObject({
      To: 'reader-1@example.org',
      MessageStream: 'broadcasts',
      TrackOpens: false,
      TrackLinks: 'None',
      Metadata: { delivery: 'dl_1' },
    });
    expect(answers[0]).toEqual({ messageId: 'pm-1' });
    expect(answers[1]).toMatchObject({ retryable: false, halting: false, quota: null });
    expect(answers[2]).toMatchObject({ quota: 'month' });
    expect(answers[3]).toMatchObject({ halting: true });
    expect(answers[4]).toEqual({ messageId: 'dl_5@news.example' });
  });

  it('is offered only by services with a request for many', () => {
    const all = clients(fetch);
    expect(all.ses.sendMany).toBeUndefined();
    expect(all.mailgun.sendMany).toBeUndefined();
    expect([all.resend.maxBatch, all.postmark.maxBatch]).toEqual([50, 50]);
  });
});

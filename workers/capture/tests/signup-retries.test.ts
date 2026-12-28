// A sign-up is answered before it is saved, so nothing that goes wrong afterwards may lose it: a
// lost database connection at any statement (subscribe in @swarm/engine is run again), or a mail
// service that refuses the confirmation (the request goes back to the cron and to the visitor).
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { retryRead } from '@swarm/db';
import { newId } from '@swarm/domain';
import {
  MAX_SENDS,
  REMINDER_AFTER_MS,
  sendConfirmation,
  sendGentleReminders,
  subscribe,
  type SubscribeDeps,
  type SubscribeInput,
} from '@swarm/engine';
import type { OutgoingMail } from '@swarm/mail';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { audienceDeps } from '../src/context';
import { parseCaptureEnv } from '../src/env';
import worker from '../src/index';
import {
  addMember,
  daily,
  enableFlag,
  HOST,
  mailTo,
  member,
  nextIp,
  ORIGIN,
  seedChannel,
  seedForm,
  uniqueEmail,
} from './helpers';

const HOUR = 60 * 60 * 1000;
/** As in confirm.ts: a confirmation without an answer for this long is marked as such. */
const UNANSWERED_MS = 15_000;
const LOST = 'Network connection lost.';

/**
 * The database with its connection lost once, at the `at`-th statement or batch: before it ran, or
 * after, when it was written and only the answer is missing.
 */
function losing(at: number, when: 'before' | 'after') {
  let calls = 0;
  const originals = new WeakMap<object, D1PreparedStatement>();
  const step = async <T>(work: () => Promise<T>): Promise<T> => {
    const mine = calls++ === at;
    if (mine && when === 'before') throw new Error(LOST);
    const result = await work();
    if (mine) throw new Error(LOST);
    return result;
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: (...args: []) => step(() => statement.first(...args)),
      all: () => step(() => statement.all()),
      run: () => step(() => statement.run()),
    } as unknown as D1PreparedStatement;
    originals.set(wrapped, statement);
    return wrapped;
  };
  const db = {
    prepare: (sql: string) => wrap(env.DB.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) =>
      step(() => env.DB.batch(statements.map((s) => originals.get(s) ?? s))),
  } as unknown as D1Database;
  return { db, calls: () => calls };
}

/** A mail service that refuses while `down` says so. */
function mailbox(down: (mail: OutgoingMail) => boolean = () => false) {
  const sent: OutgoingMail[] = [];
  return {
    sent,
    mail: {
      send: async (mail: OutgoingMail) => {
        if (down(mail)) throw new Error('mail service unavailable');
        sent.push(mail);
        return { providerId: `m${sent.length}` };
      },
    } as unknown as SubscribeDeps['mail'],
  };
}

const deps = (overrides: Partial<SubscribeDeps>): SubscribeDeps => ({
  ...audienceDeps(parseCaptureEnv(env)),
  ...overrides,
});

const requestFor = (memberId: string) =>
  env.DB.prepare(
    `SELECT id, sent_count, last_sent_at, reminded_at, unanswered_until, created_at
       FROM confirm_requests WHERE member_id = ?1`,
  )
    .bind(memberId)
    .first<{
      id: string;
      sent_count: number;
      last_sent_at: number;
      reminded_at: number | null;
      unanswered_until: number | null;
      created_at: number;
    }>();

describe('a sign-up whose database connection is lost', () => {
  /** Everything a sign-up writes, without the ids and times that differ between runs. */
  async function setup(doubleOptIn: boolean) {
    const channel = await seedChannel();
    const now = Date.now();
    const roster = newId('roster');
    const field = newId('memberField');
    const champion = await addMember(channel.channelId, uniqueEmail('champion'), 'active');
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO rosters (id, channel_id, name, created_at, updated_at) VALUES (?1, ?2, 'Deals', ?3, ?3)`,
      ).bind(roster, channel.channelId, now),
      env.DB.prepare(
        `INSERT INTO member_fields (id, channel_id, key, label, type, created_at, updated_at)
         VALUES (?1, ?2, 'city', 'City', 'text', ?3, ?3)`,
      ).bind(field, channel.channelId, now),
      env.DB.prepare(`UPDATE members SET champion_code = ?1 WHERE id = ?2`).bind(
        'abcd2345',
        champion,
      ),
    ]);
    await enableFlag(channel.channelId, 'rosters');
    const form = await seedForm(channel, { rosterIds: [roster] });
    const email = uniqueEmail();
    const input: SubscribeInput = {
      channelId: channel.channelId,
      workspaceId: channel.workspaceId,
      formId: form.id,
      email,
      memberId: newId('member'),
      firstName: 'Ada',
      fields: [
        {
          def: { id: field, key: 'city', label: 'City', type: 'text', encrypted: false } as never,
          value: 'London',
        },
      ],
      doubleOptIn,
      ref: 'abcd2345',
      consent: { source: 'form', formId: form.id, ticked: true, wording: 'Yes' },
    };
    const stored = async () => {
      const id = input.memberId!;
      const rows = async (sql: string) => (await env.DB.prepare(sql).bind(id).all()).results;
      const row = await member(channel.channelId, email);
      return {
        status: row?.status,
        name: row?.first_name,
        referred: row?.referred_by === champion,
        consents: await rows(
          'SELECT ticked, wording, must_confirm FROM member_consents WHERE member_id = ?1',
        ),
        fields: await rows('SELECT value_text FROM member_field_values WHERE member_id = ?1'),
        events: await rows(
          `SELECT type FROM member_events WHERE member_id = ?1 AND type <> 'roster_joined' ORDER BY seq`,
        ),
        referrals: await rows('SELECT status FROM referrals WHERE referred_id = ?1'),
        rosters: await rows('SELECT status FROM roster_members WHERE member_id = ?1'),
        rosterEvents: await rows(
          `SELECT type FROM member_events WHERE member_id = ?1 AND type = 'roster_joined'`,
        ),
        daily: await daily(form.id),
      };
    };
    return { input, now, stored };
  }

  it.each([
    ['double opt-in', true],
    ['single opt-in', false],
  ])('ends the same wherever it is lost, %s', async (_label, doubleOptIn) => {
    const whole = await setup(doubleOptIn);
    const counted = losing(-1, 'before');
    const box = mailbox();
    await subscribe(deps({ db: counted.db, mail: box.mail, now: () => whole.now }), whole.input);
    const expected = await whole.stored();
    expect(expected).toMatchObject({
      status: doubleOptIn ? 'pending' : 'active',
      name: 'Ada',
      referred: true,
      consents: [{ ticked: 1, wording: 'Yes', must_confirm: doubleOptIn ? 1 : 0 }],
      fields: [{ value_text: 'London' }],
      events: [
        { type: 'member_joined' },
        { type: 'form_submitted' },
        ...(doubleOptIn ? [] : [{ type: 'confirmed' }]),
      ],
      referrals: [{ status: 'pending' }],
      rosters: doubleOptIn ? [] : [{ status: 'subscribed' }],
      daily: { submissions: 1, confirmed: doubleOptIn ? 0 : 1 },
    });
    expect(box.sent).toHaveLength(doubleOptIn ? 1 : 0);

    for (const when of ['before', 'after'] as const) {
      for (let at = 0; at < counted.calls(); at++) {
        const { input, now, stored } = await setup(doubleOptIn);
        const { db } = losing(at, when);
        const mail = mailbox();
        // As the route runs it: the same id and time on every try.
        const result = await retryRead(() =>
          subscribe(deps({ db, mail: mail.mail, now: () => now }), input),
        );
        const label = `lost ${when} statement ${at}`;
        expect(await stored(), label).toEqual(expected);
        expect(mail.sent, label).toHaveLength(doubleOptIn ? 1 : 0);
        expect(result.memberId, label).toBe(input.memberId);
      }
    }
  });

  it('counts a repeated sign-up of a known address once', async () => {
    const channel = await seedChannel();
    const form = await seedForm(channel);
    const email = uniqueEmail();
    const id = await addMember(channel.channelId, email, 'unsubscribed');
    const input: SubscribeInput = {
      channelId: channel.channelId,
      workspaceId: channel.workspaceId,
      formId: form.id,
      email,
      memberId: newId('member'),
      doubleOptIn: true,
      consent: { source: 'form', formId: form.id },
    };
    const now = Date.now();
    const { mail, sent } = mailbox();
    for (let i = 0; i < 2; i++) await subscribe(deps({ mail, now: () => now }), input);
    expect(sent).toHaveLength(1);
    expect(await daily(form.id)).toMatchObject({ submissions: 1 });
    const count = async (table: string) =>
      env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE member_id = ?1`).bind(id).first('n');
    expect(await count('member_events')).toBe(1);
    expect(await count('member_consents')).toBe(1);
  });

  it('is run again by the form’s route', async () => {
    const channel = await seedChannel();
    const form = await seedForm(channel);
    const email = uniqueEmail();
    let lost = 0;
    // The sign-up's own batch is written, but the answer never arrives.
    const db = new Proxy(env.DB, {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (name === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            const result = await target.batch(statements);
            if (lost++ === 0) throw new Error(LOST);
            return result;
          };
        }
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/${form.id}/subscribe`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          'cf-connecting-ip': nextIp(),
        },
        body: JSON.stringify({ turnstileToken: 'token', parentOrigin: HOST, website: '', email }),
      }),
      { ...env, DB: db },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(lost).toBeGreaterThan(1);
    expect((await member(channel.channelId, email))!.status).toBe('pending');
    expect(await daily(form.id)).toMatchObject({ submissions: 1 });
    expect(await mailTo(email)).toHaveLength(1);
  });
});

describe('a confirmation the mail service takes long to answer for', () => {
  afterEach(() => vi.restoreAllMocks());

  /**
   * A sign-up whose confirmation waits for `answer`, marked as unanswered after a moment.
   * `through` is the database it is saved in. With `again` it is the visitor's second, three days
   * after the first, whose confirmation and reminder they got.
   */
  async function unanswered({ through = () => env.DB, again = false, returning = false } = {}) {
    vi.restoreAllMocks();
    const wait = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      work: () => void,
      ms = 0,
      ...rest: []
    ) => wait(work, ms === UNANSWERED_MS ? 20 : ms, ...rest)) as typeof setTimeout);
    const channel = await seedChannel();
    const form = await seedForm(channel);
    const email = uniqueEmail();
    const input: SubscribeInput = {
      channelId: channel.channelId,
      workspaceId: channel.workspaceId,
      formId: form.id,
      email,
      memberId: newId('member'),
      doubleOptIn: true,
      consent: { source: 'form', formId: form.id },
    };
    const now = Date.now();
    if (again) {
      const first = now - 72 * HOUR;
      await subscribe(deps({ mail: mailbox().mail, now: () => first }), input);
      expect(await cron(first + REMINDER_AFTER_MS, email)).toEqual(['confirm_reminder']);
    }
    if (returning) {
      // They left in between, and asked to come back three days ago.
      const first = now - 72 * HOUR;
      await subscribe(deps({ mail: mailbox().mail, now: () => first - HOUR }), {
        ...input,
        doubleOptIn: false,
      });
      await env.DB.prepare("UPDATE members SET status = 'unsubscribed' WHERE id = ?1")
        .bind(input.memberId!)
        .run();
      await sendConfirmation(deps({ mail: mailbox().mail, now: () => first }), {
        memberId: input.memberId!,
        kind: 'return',
      });
    }
    let answer: (error?: Error) => void = () => undefined;
    const answered = new Promise<void>((resolve, reject) => {
      answer = (error) => (error ? reject(error) : resolve());
    });
    const mail = {
      send: async () => {
        await answered;
        return { messageId: 'late' };
      },
    };
    const signUp = subscribe(deps({ db: through(), mail, now: () => now }), {
      ...input,
      ...((again || returning) && { memberId: newId('member') }),
    });
    // Written down while the worker still waits: it may be stopped any moment now.
    await vi.waitFor(
      async () => {
        const request = await requestFor(input.memberId!);
        expect(request!.sent_count).toBe(again || returning ? 2 : 1);
        expect(request!.unanswered_until !== null || request!.last_sent_at < now).toBe(true);
      },
      { timeout: 5000 },
    );
    return { input, email, now, signUp, answer, memberId: input.memberId! };
  }
  const cron = async (at: number, email: string) => {
    const box = mailbox();
    await sendGentleReminders(deps({ mail: box.mail, now: () => at }));
    return box.sent.filter((mail) => mail.to === email).map((mail) => mail.category);
  };

  it('regression: goes out with the next cron run when the worker is stopped while it waits', async () => {
    const { email, now } = await unanswered();
    // The answer never comes: Cloudflare stopped the worker. The visitor waits minutes, not days.
    expect(await cron(now + 15 * 60_000, email)).toEqual(['confirm']);
    expect(await cron(now + 30 * 60_000, email)).toEqual([]);
  });

  it('regression: is left alone by the cron for as long as an answer can still come', async () => {
    const { email, now, signUp, answer, memberId } = await unanswered();
    for (const seconds of [16, 60, 3 * 60]) {
      expect(await cron(now + seconds * 1000, email)).toEqual([]);
    }
    answer();
    await signUp;
    expect(await requestFor(memberId)).toMatchObject({ sent_count: 1, last_sent_at: now });
    expect(await cron(now + 15 * 60_000, email)).toEqual([]);
  });

  it('regression: also when the visitor first signed up days ago', async () => {
    const { email, now, signUp, answer, memberId } = await unanswered({ again: true });
    for (const seconds of [16, 60, 3 * 60]) {
      expect(await cron(now + seconds * 1000, email)).toEqual([]);
    }
    answer();
    await signUp;
    expect(await requestFor(memberId)).toMatchObject({ sent_count: 2, last_sent_at: now });
    // They had their one reminder.
    expect(await cron(now + 15 * 60_000, email)).toEqual([]);
    expect(await cron(now + REMINDER_AFTER_MS, email)).toEqual([]);

    // The answer never comes for this one.
    const stopped = await unanswered({ again: true });
    expect(await cron(stopped.now + 15 * 60_000, stopped.email)).toEqual(['confirm']);
    expect(await cron(stopped.now + 30 * 60_000, stopped.email)).toEqual([]);
  });

  it('regression: also when someone who left asked to come back days ago', async () => {
    const { email, now, signUp, answer, memberId } = await unanswered({ returning: true });
    for (const seconds of [16, 60, 3 * 60]) {
      expect(await cron(now + seconds * 1000, email)).toEqual([]);
    }
    answer();
    await signUp;
    expect(await requestFor(memberId)).toMatchObject({ sent_count: 2, last_sent_at: now });
    expect(await cron(now + 15 * 60_000, email)).toEqual([]);

    const stopped = await unanswered({ returning: true });
    expect(await cron(stopped.now + 15 * 60_000, stopped.email)).toEqual(['confirm']);
    expect(await cron(stopped.now + 30 * 60_000, stopped.email)).toEqual([]);
  });

  it('regression: is not sent again when the visitor asks again while it is on its way', async () => {
    const { input, email, now, signUp, answer, memberId } = await unanswered();
    const box = mailbox();
    const again = async (at: number) =>
      (
        await subscribe(deps({ mail: box.mail, now: () => at }), {
          ...input,
          memberId: newId('member'),
        })
      ).outcome;
    expect(await again(now + 20_000)).toBe('rate_limited');
    expect(await again(now + 3 * 60_000)).toBe('rate_limited');
    expect(box.sent).toEqual([]);
    answer();
    await signUp;
    expect(await requestFor(memberId)).toMatchObject({ sent_count: 1, unanswered_until: null });
    // It went out: the usual ten minutes apply.
    expect(await again(now + 5 * 60_000)).toBe('rate_limited');
    expect(await cron(now + 15 * 60_000, email)).toEqual([]);
    expect(box.sent).toEqual([]);
  });

  it('regression: counts as sent also when the database’s own answers were lost', async () => {
    /** The connection is lost right after each time this was written down. */
    let lost = 0;
    const wrap = (statement: D1PreparedStatement, putsBack: boolean): D1PreparedStatement => {
      const step = async <T>(work: () => Promise<T>): Promise<T> => {
        const result = await work();
        if (!putsBack) return result;
        lost++;
        throw new Error(LOST);
      };
      const original = { bind: statement.bind.bind(statement) };
      return Object.assign(statement, {
        bind: (...values: unknown[]) => wrap(original.bind(...values), putsBack),
        ...(putsBack && {
          first: (
            (get) =>
            (...args: []) =>
              step(() => get(...args))
          )(statement.first.bind(statement)),
          run: (
            (write) => () =>
              step(() => write())
          )(statement.run.bind(statement)),
        }),
      });
    };
    const { email, now, signUp, answer, memberId } = await unanswered({
      through: () =>
        ({
          prepare: (sql: string) =>
            wrap(env.DB.prepare(sql), /unanswered_until = \?1|reminded_at = NULL/.test(sql)),
          batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
        }) as unknown as D1Database,
    });
    answer();
    expect(await signUp).toMatchObject({ outcome: 'created_pending' });
    expect(lost).toBeGreaterThan(0);
    expect(await requestFor(memberId)).toMatchObject({ sent_count: 1, last_sent_at: now });
    expect(await cron(now + 15 * 60_000, email)).toEqual([]);
    expect(await cron(now + REMINDER_AFTER_MS, email)).toEqual(['confirm_reminder']);
  });

  it('counts as sent when the service takes it after all', async () => {
    const { email, now, signUp, answer, memberId } = await unanswered();
    answer();
    expect(await signUp).toMatchObject({ outcome: 'created_pending' });
    expect(await requestFor(memberId)).toMatchObject({ sent_count: 1, last_sent_at: now });
    expect(await cron(now + 15 * 60_000, email)).toEqual([]);
    expect(await cron(now + REMINDER_AFTER_MS, email)).toEqual(['confirm_reminder']);
  });

  it('is put back when the answer is no', async () => {
    const { email, now, signUp, answer, memberId } = await unanswered();
    answer(new Error('mail service unavailable'));
    expect(await signUp).toMatchObject({ mailError: 'mail service unavailable' });
    expect(await requestFor(memberId)).toMatchObject({ unanswered_until: null });
    expect(await cron(now + 15 * 60_000, email)).toEqual(['confirm']);
  });

  it('is not counted as sent over a newer try of the visitor', async () => {
    const { input, email, now, signUp, answer, memberId } = await unanswered();
    const box = mailbox();
    // The time for an answer is over, and the cron hasn't been by yet.
    const later = now + 5 * 60_000;
    const again = await subscribe(deps({ mail: box.mail, now: () => later }), {
      ...input,
      memberId: newId('member'),
    });
    expect(again.outcome).toBe('resent');
    answer();
    await signUp;
    expect(await requestFor(memberId)).toMatchObject({ sent_count: 2, last_sent_at: later });
    expect(await cron(now + 15 * 60_000, email)).toEqual([]);
  });
});

describe('a confirmation the mail service refuses', () => {
  async function refused() {
    const channel = await seedChannel();
    const form = await seedForm(channel);
    const email = uniqueEmail();
    const input: SubscribeInput = {
      channelId: channel.channelId,
      workspaceId: channel.workspaceId,
      formId: form.id,
      email,
      doubleOptIn: true,
      consent: { source: 'form', formId: form.id },
    };
    const now = Date.now();
    const result = await subscribe(deps({ mail: mailbox(() => true).mail, now: () => now }), input);
    expect(result).toMatchObject({
      outcome: 'created_pending',
      mailError: 'mail service unavailable',
    });
    return { input, email, now, memberId: result.memberId! };
  }
  const only = (box: ReturnType<typeof mailbox>, email: string) =>
    box.sent.filter((mail) => mail.to === email);

  it('goes out with the next cron run, as the confirmation it was, with a reminder later', async () => {
    const { email, now, memberId } = await refused();
    const box = mailbox();
    const run = (at: number) => sendGentleReminders(deps({ mail: box.mail, now: () => at }));
    await run(now + 15 * 60_000);
    expect(only(box, email).map((m) => m.category)).toEqual(['confirm']);
    // Sent, so it isn't found again until the reminder is due.
    await run(now + 30 * 60_000);
    expect(only(box, email)).toHaveLength(1);
    await run(now + 15 * 60_000 + REMINDER_AFTER_MS);
    await run(now + 30 * 60_000 + REMINDER_AFTER_MS);
    expect(only(box, email).map((m) => m.category)).toEqual(['confirm', 'confirm_reminder']);
    expect((await requestFor(memberId))!.reminded_at).not.toBeNull();
  });

  it('goes out at once when the visitor tries again', async () => {
    const { input, email, now } = await refused();
    const box = mailbox();
    const again = await subscribe(deps({ mail: box.mail, now: () => now + 5000 }), input);
    expect(again.outcome).toBe('resent');
    expect(only(box, email)).toHaveLength(1);
    // That one was sent, so the usual ten minutes apply from here.
    const third = await subscribe(deps({ mail: box.mail, now: () => now + 10_000 }), input);
    expect(third.outcome).toBe('rate_limited');
    expect(only(box, email)).toHaveLength(1);
  });

  it('is given up on after a bounded number of tries', async () => {
    const { input, email, now, memberId } = await refused();
    let tries = 0;
    const dead = mailbox((mail) => mail.to === email && ++tries > 0);
    // The visitor keeps trying, and so does the cron, for a week.
    for (let at = now; at < now + 7 * 24 * HOUR; at += HOUR) {
      await sendGentleReminders(deps({ mail: dead.mail, now: () => at }));
      await subscribe(deps({ mail: dead.mail, now: () => at + 1000 }), input);
    }
    expect(only(dead, email)).toEqual([]);
    // The first try was one of MAX_SENDS; the one reminder comes on top.
    expect(tries).toBe(MAX_SENDS);
    expect((await requestFor(memberId))!.sent_count).toBe(MAX_SENDS);
  });

  it('still tells whoever called, and leaves an address suppressed since alone', async () => {
    const channel = await seedChannel();
    const email = uniqueEmail();
    const id = await addMember(channel.channelId, email, 'unsubscribed');
    const now = Date.now();
    await expect(
      sendConfirmation(deps({ mail: mailbox(() => true).mail, now: () => now }), {
        memberId: id,
        kind: 'return',
      }),
    ).rejects.toThrow('mail service unavailable');
    await env.DB.prepare(
      `INSERT INTO suppressions (id, workspace_id, email, reason, created_at)
       VALUES (?1, ?2, ?3, 'complaint', 0)`,
    )
      .bind(newId('suppression'), channel.workspaceId, email)
      .run();
    const box = mailbox();
    await sendGentleReminders(deps({ mail: box.mail, now: () => now + 15 * 60_000 }));
    expect(only(box, email)).toEqual([]);
    // Taken off the list, not found again by every run.
    expect((await requestFor(id))!.reminded_at).not.toBeNull();
  });
});

describe('a reminder the mail service refuses', () => {
  it('doesn’t stop the others, and goes out on a later run', async () => {
    const channel = await seedChannel();
    const form = await seedForm(channel);
    const now = Date.now();
    const emails = [uniqueEmail('first'), uniqueEmail('second')];
    for (const [i, email] of emails.entries()) {
      await subscribe(deps({ mail: mailbox().mail, now: () => now + i }), {
        channelId: channel.channelId,
        workspaceId: channel.workspaceId,
        formId: form.id,
        email,
        doubleOptIn: true,
      });
    }
    const due = now + REMINDER_AFTER_MS + HOUR;
    let down = true;
    const box = mailbox((mail) => down && mail.to === emails[0]);
    const errors: string[] = [];
    const run = (at: number) =>
      sendGentleReminders(deps({ mail: box.mail, now: () => at }), 50, (error) =>
        errors.push(error.message),
      );
    const reminded = () =>
      box.sent.filter((m) => emails.includes(m.to)).map((m) => [m.to, m.category]);
    await run(due);
    expect(errors).toEqual(['mail service unavailable']);
    expect(reminded()).toEqual([[emails[1], 'confirm_reminder']]);
    down = false;
    await run(due + 2 * HOUR);
    await run(due + 4 * HOUR);
    expect(reminded()).toEqual([
      [emails[1], 'confirm_reminder'],
      [emails[0], 'confirm_reminder'],
    ]);
  });
});

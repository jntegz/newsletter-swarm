// A bounce or complaint can arrive before the send worker has recorded the email it is about. It
// must be refused so the provider sends it again, never acknowledged and lost.
import { SELF, env } from 'cloudflare:test';
import { newId } from '@swarm/domain';
import { bounceCode, mailgunSignature, svixSignature, unsubscribeCode } from '@swarm/engine';
import { parseKeyring } from '@swarm/tokens';
import { describe, expect, it } from 'vitest';
import { handleEmail } from '../src/index';

/** A send whose email to one Member is out but not recorded; `record` writes the Delivery. */
async function unrecorded(sentAt = Date.now()) {
  const now = Date.now();
  const id = {
    workspace: newId('workspace'),
    channel: newId('channel'),
    member: newId('member'),
    dispatch: newId('dispatch'),
    broadcast: newId('broadcast'),
    delivery: newId('delivery', sentAt),
  };
  const email = `reader-${crypto.randomUUID().slice(0, 8)}@example.org`;
  const messageId = `${id.delivery}@mail.swarm.test`;
  const db = env.DB;
  await db.batch([
    db
      .prepare("INSERT INTO workspaces (id, name, created_at, updated_at) VALUES (?1, 'W', ?2, ?2)")
      .bind(id.workspace, now),
    db
      .prepare(
        `INSERT INTO channels (id, workspace_id, slug, name, created_at, updated_at) VALUES (?1, ?2, ?3, 'Field Notes', ?4, ?4)`,
      )
      .bind(id.channel, id.workspace, `ch-${crypto.randomUUID().slice(0, 8)}`, now),
    db
      .prepare(
        'INSERT INTO members (id, channel_id, email, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)',
      )
      .bind(id.member, id.channel, email, now),
    db
      .prepare(
        `INSERT INTO dispatches (id, channel_id, subject, content_json, status, created_at, updated_at) VALUES (?1, ?2, 'S', '{"type":"doc","content":[]}', 'sent', ?3, ?3)`,
      )
      .bind(id.dispatch, id.channel, now),
    db
      .prepare(
        `INSERT INTO broadcasts (id, dispatch_id, channel_id, workspace_id, status, subject, preheader, html, text, from_name, from_address, track_opens, created_at, last_progress_at)
         VALUES (?1, ?2, ?3, ?4, 'sending', 'S', '', '', '', 'F', 'f@mail.swarm.test', 1, ?5, ?5)`,
      )
      .bind(id.broadcast, id.dispatch, id.channel, id.workspace, now),
  ]);
  const record = () =>
    db
      .prepare(
        `INSERT INTO deliveries (id, broadcast_id, channel_id, member_id, email, provider_message_id, status, sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'sent', ?7)`,
      )
      .bind(id.delivery, id.broadcast, id.channel, id.member, email, messageId, now)
      .run();
  const status = async () =>
    (
      await db
        .prepare('SELECT status FROM members WHERE id = ?1')
        .bind(id.member)
        .first<{ status: string }>()
    )?.status;
  return { ...id, email, messageId, record, status };
}

type Seed = Awaited<ReturnType<typeof unrecorded>>;

async function svix(path: string, secret: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const id = `msg_${crypto.randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await svixSignature(secret, id, timestamp, body);
  return () =>
    SELF.fetch(`https://events.swarm.test${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'svix-id': id,
        'svix-timestamp': timestamp,
        'svix-signature': `v1,${signature}`,
      },
      body,
    });
}

/** The same signed request each time, as a provider's retry is. */
const providers: Record<string, (s: Seed) => Promise<() => Promise<Response>>> = {
  Resend: (s) =>
    svix('/resend', env.RESEND_WEBHOOK_SECRET, {
      type: 'email.complained',
      data: { email_id: crypto.randomUUID(), to: [s.email], tags: { delivery: s.delivery } },
    }),
  "a person's own mail server": (s) =>
    svix('/smtp-feedback', env.SMTP_FEEDBACK_SECRET, {
      type: 'complaint',
      messageId: s.messageId,
    }),
  Mailgun: async (s) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const token = crypto.randomUUID();
    const signature = await mailgunSignature(env.MAILGUN_WEBHOOK_SIGNING_KEY, timestamp, token);
    const body = JSON.stringify({
      signature: { timestamp, token, signature },
      'event-data': {
        event: 'complained',
        timestamp: Date.now() / 1000,
        recipient: s.email,
        message: { headers: { 'message-id': s.messageId } },
        'user-variables': { delivery: s.delivery },
      },
    });
    return () =>
      SELF.fetch('https://events.swarm.test/mailgun', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
  },
  Postmark: async (s) => {
    const body = JSON.stringify({
      RecordType: 'SpamComplaint',
      ID: Math.floor(Math.random() * 1e9),
      Email: s.email,
      MessageID: s.messageId,
      Metadata: { delivery: s.delivery },
    });
    return () => postmark(body);
  },
};

const postmark = (body: string) =>
  SELF.fetch('https://events.swarm.test/postmark', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Basic ${btoa(`swarm:${env.POSTMARK_WEBHOOK_SECRET}`)}`,
    },
    body,
  });

describe('an event for an email that is not recorded yet', () => {
  for (const [name, request] of Object.entries(providers)) {
    it(`regression: ${name} is asked to send it again, and the retry is applied`, async () => {
      const s = await unrecorded();
      const send = await request(s);
      const early = await send();
      expect(early.status).toBe(503);
      expect(await early.json()).toMatchObject({ error: { code: 'unavailable' } });
      expect(await s.status()).toBe('active');

      await s.record();
      const retry = await send();
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ data: { handled: true, kind: 'complaint' } });
      expect(await s.status()).toBe('complained');
    });
  }

  it('one for an email sent longer ago is acknowledged: a retry would never find it', async () => {
    const s = await unrecorded(Date.now() - 20 * 60_000);
    const send = await providers.Resend!(s);
    const res = await send();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { handled: false } });
  });

  it('regression: Postmark’s own unsubscribe link', async () => {
    const s = await unrecorded();
    const body = JSON.stringify({
      RecordType: 'SubscriptionChange',
      MessageID: s.messageId,
      Recipient: s.email,
      Origin: 'Recipient',
      SuppressSending: true,
      SuppressionReason: 'ManualSuppression',
      Metadata: { delivery: s.delivery },
    });
    expect((await postmark(body)).status).toBe(503);
    await s.record();
    expect((await postmark(body)).status).toBe(200);
    expect(await s.status()).toBe('unsubscribed');
  });
});

describe('mail about an email that is not recorded yet', () => {
  const message = (to: string, raw = '') => {
    const rejected: string[] = [];
    return {
      rejected,
      mail: {
        to,
        from: 'MAILER-DAEMON@mx.example',
        rawSize: raw.length,
        raw: new Blob([raw]).stream(),
        headers: new Headers(),
        setReject: (reason: string) => rejected.push(reason),
      } as unknown as ForwardableEmailMessage,
    };
  };

  it('regression: a bounce fails for now, so the mail server delivers it again', async () => {
    const s = await unrecorded();
    const to = `bounce+${await bounceCode(parseKeyring(env.BOUNCE_KEYS), s.delivery)}@unsubscribe.swarm.test`;
    const raw =
      'Content-Type: multipart/report\r\n\r\nFinal-Recipient: rfc822; x@example.org\r\nAction: failed\r\nStatus: 4.2.2\r\n';
    const early = message(to, raw);
    await expect(handleEmail(early.mail, env)).rejects.toThrow('still being recorded');
    expect(early.rejected).toEqual([]);

    await s.record();
    await handleEmail(message(to, raw).mail, env);
    const bounces = await env.DB.prepare(
      'SELECT soft_streak FROM bounce_states WHERE workspace_id = ?1 AND email = ?2',
    )
      .bind(s.workspace, s.email)
      .first<{ soft_streak: number }>();
    expect(bounces?.soft_streak).toBe(1);
  });

  it('regression: an unsubscribe by email fails for now instead of "Unknown address"', async () => {
    const s = await unrecorded();
    const code = await unsubscribeCode(parseKeyring(env.UNSUBSCRIBE_KEYS), s.delivery);
    const early = message(`unsub+${code}@unsubscribe.swarm.test`);
    await expect(handleEmail(early.mail, env)).rejects.toThrow('still being recorded');
    expect(early.rejected).toEqual([]);

    await s.record();
    await handleEmail(message(`unsub+${code}@unsubscribe.swarm.test`).mail, env);
    expect(await s.status()).toBe('unsubscribed');
  });
});

describe('webhook ids', () => {
  it('a delivered event claims none: applying it again changes nothing', async () => {
    const s = await unrecorded();
    await s.record();
    const send = await svix('/resend', env.RESEND_WEBHOOK_SECRET, {
      type: 'email.delivered',
      data: { email_id: crypto.randomUUID(), to: [s.email], tags: { delivery: s.delivery } },
    });
    const before = await env.DB.prepare('SELECT count(*) AS n FROM svix_webhook_ids').first('n');
    for (let i = 0; i < 2; i++) {
      expect(await (await send()).json()).toMatchObject({ data: { handled: true } });
    }
    expect(await env.DB.prepare('SELECT count(*) AS n FROM svix_webhook_ids').first('n')).toBe(
      before,
    );
  });
});

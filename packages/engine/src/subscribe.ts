/**
 * Joining a Channel through a Capture Form (or the no-JS form post).
 *
 * The caller answers the visitor before this runs and the answer never depends on it, so the
 * response can't reveal whether an address is already on the list. What happens here does:
 *   new address        → a Member, pending with a confirmation (double opt-in) or active
 *   pending            → the confirmation is resent (rate limited)
 *   unsubscribed       → a "welcome back, confirm" email; only confirming brings them back
 *   active or paused   → nothing
 *   bounced, complained or suppressed → nothing
 *   erased (Privacy Center)  → nothing, ever: the address is kept only as a hash
 * Only a brand-new Member takes the submitted name, profile fields and referral, so a stranger
 * can't overwrite someone else's details by typing their address. Referrals are recorded by
 * champions.ts (pending, network prefix only, self-referrals refused). A form's Rosters are
 * joined by a new Member only, at single opt-in or at the confirm (docs/rosters.md).
 *
 * RUNNING IT AGAIN
 * The visitor already has their answer, so the callers run this again when the database fails for
 * a moment. It is safe with the same `memberId` and the same `now`: everything the Member is
 * made of (the row, consent, profile fields, events, counts) is one batch whose statements each
 * check what an earlier try left, and a Member with this id is one this sign-up made, so the steps
 * after the batch run for it too. Those can be repeated: a referral and a Roster are recorded
 * once, and a confirmation that was sent is not sent twice (confirm.ts).
 */
import { retryRead } from '@swarm/db';
import type { AttributionInput, FieldValue, MemberStatus, StoredSource } from '@swarm/domain';
import { cleanRef, recordReferral, resolveReferrer } from './champions';
import {
  bumpFormDaily,
  ConfirmationMailError,
  sendConfirmation,
  type AudienceDeps,
  type SendConfirmationResult,
} from './confirm';
import { consentForNewMemberStatement, recordConsent, type ConsentInput } from './consents';
import { first, newIdFor, run } from './db';
import type { MemberEventInput } from './events';
import { storedValue, toStored, type FieldDef } from './fields';
import { isErasedAddress } from './privacy';
import { joinFormRosters } from './rosters';
import { isSuppressedFor } from './suppressions';
import { isPrivacyVault, type PrivacyKeys } from './vault-ports';

export interface SubmittedField {
  def: FieldDef & { id: string };
  /** Already normalised with normalizeFieldValue. */
  value: FieldValue;
}

export interface SubscribeInput {
  channelId: string;
  workspaceId: string;
  formId: string | null;
  /** Lowercased and validated. */
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  fields?: SubmittedField[];
  doubleOptIn: boolean;
  attribution?: AttributionInput;
  /** The referrer's champion_code (or, from older embeds, Member id). Validated here. */
  ref?: string | null;
  /** The visitor's address (cf-connecting-ip); only its /24 or /48 is stored, on a referral. */
  ip?: string | null;
  /** What the person was shown and agreed to; kept for a new, pending or returning Member. */
  consent?: Omit<ConsentInput, 'mustConfirm'>;
  /**
   * The id to give the Member if this sign-up creates one. The caller picks it before the
   * response so a Signup Journey token can name the row this sign-up adds, and nothing else.
   */
  memberId?: string;
}

export type SubscribeOutcome =
  'created_pending' | 'created_active' | 'resent' | 'returning' | 'rate_limited' | 'ignored';

export interface SubscribeResult {
  outcome: SubscribeOutcome;
  memberId: string | null;
  /** Why the confirmation didn't go out. The sign-up stands and the cron sends it (confirm.ts). */
  mailError?: string;
}

const TOUCH = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

const clip = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

/**
 * Merges a sign-up's attribution into a Member's source: first-touch keys (UTMs, referrer,
 * first_url, ref) are kept once set; `current` and `current_url` always take the latest.
 */
export function mergeSource(
  existing: StoredSource,
  input: AttributionInput | undefined,
  extra: { formId: string | null; ref: string | null },
): StoredSource {
  const next: StoredSource = { ...existing };
  const first = input?.first ?? {};
  const current = input?.current ?? {};
  const keep = <K extends keyof StoredSource>(key: K, value: StoredSource[K] | undefined) => {
    if (next[key] === undefined && value !== undefined) next[key] = value;
  };
  for (const key of TOUCH) keep(key, clip(first[key], 200) ?? clip(current[key], 200));
  keep('referrer', clip(first.referrer, 2048) ?? clip(current.referrer, 2048));
  keep('first_url', clip(first.first_url, 2048) ?? clip(current.current_url, 2048));
  if (extra.ref) keep('ref', extra.ref);
  const latest: NonNullable<StoredSource['current']> = {};
  for (const key of TOUCH) {
    const value = clip(current[key], 200);
    if (value !== undefined) latest[key] = value;
  }
  const referrer = clip(current.referrer, 2048);
  if (referrer !== undefined) latest.referrer = referrer;
  if (Object.keys(latest).length) next.current = latest;
  const url = clip(current.current_url, 2048);
  if (url !== undefined) next.current_url = url;
  if (extra.formId) next.form_id = extra.formId;
  return next;
}

export interface SubscribeDeps extends AudienceDeps {
  /** Erasure markers: the vault (capture, site), or FIELD_KEYS in engine tests. */
  fieldKeys: PrivacyKeys;
  /**
   * Seals a sign-up's encrypted values for the Member it creates (@swarm/vault
   * sealSignupFields). Without it a form with an encrypted field can't be stored.
   */
  sealSignup?: (
    memberId: string,
    values: Record<string, FieldValue>,
  ) => Promise<Record<string, string>>;
}

/** The encrypted profile fields of a sign-up as stored, by field key. */
async function sealFields(
  deps: SubscribeDeps,
  memberId: string,
  fields: readonly SubmittedField[],
): Promise<Record<string, string>> {
  const encrypted = fields.filter((f) => f.def.encrypted && f.value !== null);
  if (!encrypted.length) return {};
  if (deps.sealSignup) {
    return deps.sealSignup(
      memberId,
      Object.fromEntries(encrypted.map((f) => [f.def.key, f.value])),
    );
  }
  if (isPrivacyVault(deps.fieldKeys) || !deps.fieldKeys) {
    throw new Error('Encrypted profile fields need the vault');
  }
  const sealed: Record<string, string> = {};
  for (const f of encrypted) {
    sealed[f.def.key] = (await toStored(f.def, f.value, deps.fieldKeys))?.value_enc as string;
  }
  return sealed;
}

/** The values of a Member being inserted in the same batch; nothing when that found the address taken. */
function fieldStatements(
  db: D1Database,
  memberId: string,
  fields: readonly SubmittedField[],
  sealed: Record<string, string>,
  now: number,
): D1PreparedStatement[] {
  return fields.flatMap((field) => {
    const stored = storedValue(field.def, field.value, sealed[field.def.key]);
    if (!stored) return [];
    return [
      db
        .prepare(
          // A field deleted since the form was read must not cost the whole sign-up.
          `INSERT INTO member_field_values (member_id, field_id, value_text, value_num, value_enc, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6
            WHERE EXISTS (SELECT 1 FROM members WHERE id = ?1)
              AND EXISTS (SELECT 1 FROM member_fields WHERE id = ?2)
           ON CONFLICT DO NOTHING`,
        )
        .bind(memberId, field.def.id, stored.value_text, stored.value_num, stored.value_enc, now),
    ];
  });
}

/** An event of a Member being inserted in the same batch, once per Member and type. */
const newMemberEventStatement = (db: D1Database, event: MemberEventInput, now: number) =>
  db
    .prepare(
      `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
       SELECT m.channel_id, m.id, ?2, ?3, ?4 FROM members m
        WHERE m.id = ?1
          AND NOT EXISTS (SELECT 1 FROM member_events e WHERE e.member_id = m.id AND e.type = ?2)`,
    )
    .bind(event.memberId, event.type, JSON.stringify(event.payload), now);

/** What a new Member's sign-up says on the event bus (Flow triggers, Phase 6). */
function joinEvents(
  memberId: string,
  status: MemberStatus,
  formId: string | null,
): MemberEventInput[] {
  const form = formId ? { formId } : {};
  return [
    { type: 'member_joined', memberId, payload: { source: 'form', status, ...form } },
    ...(formId
      ? [{ type: 'form_submitted' as const, memberId, payload: { formId, created: true } }]
      : []),
    ...(status === 'active'
      ? [
          {
            type: 'confirmed' as const,
            memberId,
            payload: { method: 'single_opt_in' as const, ...form },
          },
        ]
      : []),
  ];
}

/**
 * This submission was already recorded by an earlier try: its Member is there, or the Member the
 * address belonged to has its event. ?1 the Channel, ?2 the address, ?3 the new Member's id, ?4 now.
 */
const ALREADY_RECORDED = `EXISTS (
  SELECT 1 FROM members m
   WHERE m.channel_id = ?1 AND m.email = ?2
     AND (m.id = ?3 OR EXISTS (SELECT 1 FROM member_events e
                                WHERE e.member_id = m.id AND e.created_at = ?4 AND e.type = 'form_submitted')))`;

/** The confirmation for a sign-up, whose mail failing doesn't undo the sign-up. */
async function confirmSignup(
  deps: SubscribeDeps,
  input: Parameters<typeof sendConfirmation>[1],
): Promise<{ sent: SendConfirmationResult; mailError?: string }> {
  try {
    return { sent: await sendConfirmation(deps, input) };
  } catch (error) {
    if (!(error instanceof ConfirmationMailError)) throw error;
    return { sent: 'sent', mailError: error.message };
  }
}

/** The consent given with a repeated sign-up, once however often the sign-up is run. */
const recordRepeatConsent = (
  db: D1Database,
  memberId: string,
  consent: Omit<ConsentInput, 'mustConfirm'>,
  now: number,
) =>
  retryRead(async () => {
    const there = await first(
      db,
      'SELECT 1 FROM member_consents WHERE member_id = ?1 AND created_at = ?2 LIMIT 1',
      memberId,
      now,
    );
    if (!there) await recordConsent(db, memberId, { ...consent, mustConfirm: true }, now);
  });

export async function subscribe(
  deps: SubscribeDeps,
  input: SubscribeInput,
): Promise<SubscribeResult> {
  const { db } = deps;
  const now = deps.now ? deps.now() : Date.now();
  const email = input.email.trim().toLowerCase();
  const { formId } = input;

  const suppressed = await isSuppressedFor(db, input.workspaceId, input.channelId, email);
  if (suppressed || (await isErasedAddress(db, input.workspaceId, email, deps.fieldKeys))) {
    if (formId) await bumpFormDaily(db, formId, 'submissions', now);
    return { outcome: 'ignored', memberId: null };
  }

  const ref = cleanRef(input.ref);
  const id = input.memberId ?? newIdFor('member', now);
  const status: MemberStatus = input.doubleOptIn ? 'pending' : 'active';
  const source = mergeSource({}, input.attribution, { formId, ref });
  const day = new Date(now).toISOString().slice(0, 10);
  const fields = input.fields ?? [];
  // Before the batch: a sign-up whose encrypted answers can't be sealed adds no Member at all.
  const sealed = await sealFields(deps, id, fields);
  // ON CONFLICT keeps an existing Member untouched; two racing sign-ups create one row. What comes
  // with a new Member goes in the same batch, so there is never a Member without their consent,
  // answers or events. Each statement looks for this Member id, which exists only if this sign-up
  // created the Member.
  const results = await db.batch<{ id: string; status: MemberStatus; source_json: string }>([
    ...(formId
      ? [
          // First, while the Member isn't there yet: a second try doesn't count again.
          db
            .prepare(
              `INSERT INTO capture_form_daily (form_id, day, submissions) SELECT ?5, ?6, 1
                WHERE NOT ${ALREADY_RECORDED}
               ON CONFLICT (form_id, day) DO UPDATE SET submissions = submissions + 1`,
            )
            .bind(input.channelId, email, id, now, formId, day),
        ]
      : []),
    db
      .prepare(
        `INSERT INTO members (id, channel_id, email, first_name, last_name, status, source_json, form_id,
                          consent_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
     ON CONFLICT (channel_id, email) DO NOTHING`,
      )
      .bind(
        id,
        input.channelId,
        email,
        input.firstName?.trim().slice(0, 80) || null,
        input.lastName?.trim().slice(0, 80) || null,
        status,
        JSON.stringify(source),
        formId,
        // Single opt-in records consent at the form submission; double opt-in at the confirm.
        status === 'active' ? now : null,
        now,
      ),
    ...(input.consent
      ? [
          consentForNewMemberStatement(
            db,
            id,
            { ...input.consent, mustConfirm: input.doubleOptIn },
            now,
          ),
        ]
      : []),
    ...fieldStatements(db, id, fields, sealed, now),
    ...(formId && status === 'active'
      ? [
          // Before the events: a Member who already has theirs was counted with them.
          db
            .prepare(
              `INSERT INTO capture_form_daily (form_id, day, confirmed) SELECT ?1, ?2, 1
                WHERE EXISTS (SELECT 1 FROM members WHERE id = ?3)
                  AND NOT EXISTS (SELECT 1 FROM member_events WHERE member_id = ?3)
               ON CONFLICT (form_id, day) DO UPDATE SET confirmed = confirmed + 1`,
            )
            .bind(formId, day, id),
        ]
      : []),
    ...joinEvents(id, status, formId).map((event) => newMemberEventStatement(db, event, now)),
    ...(formId
      ? [
          // The same address again: the submission is an event of the Member it belongs to.
          db
            .prepare(
              `INSERT INTO member_events (channel_id, member_id, type, payload_json, created_at)
               SELECT channel_id, id, 'form_submitted', ?5, ?4 FROM members
                WHERE channel_id = ?1 AND email = ?2 AND NOT ${ALREADY_RECORDED}`,
            )
            .bind(
              input.channelId,
              email,
              id,
              now,
              JSON.stringify({ formId, created: false } satisfies Extract<
                MemberEventInput,
                { type: 'form_submitted' }
              >['payload']),
            ),
        ]
      : []),
    db
      .prepare('SELECT id, status, source_json FROM members WHERE channel_id = ?1 AND email = ?2')
      .bind(input.channelId, email),
  ]);
  const member = results.at(-1)?.results[0];
  if (!member) return { outcome: 'ignored', memberId: null };

  if (member.id === id) {
    const referrerId = await resolveReferrer(db, input.channelId, ref);
    if (referrerId) {
      const recorded = await recordReferral(
        db,
        {
          channelId: input.channelId,
          referrerId,
          referredId: id,
          referredEmail: email,
          ip: input.ip ?? null,
        },
        now,
      );
      // An earlier try recorded the referral and may have failed before it named the referrer here.
      if (recorded === 'duplicate') {
        await run(
          db,
          `UPDATE members SET referred_by = (SELECT referrer_id FROM referrals WHERE referred_id = ?1)
            WHERE id = ?1 AND referred_by IS NULL`,
          id,
        );
      }
    }
    if (status === 'active') {
      // Rosters (Phase 8): single opt-in joins the form's Rosters now; double opt-in on confirm.
      if (formId) await joinFormRosters(db, id, formId, now);
      return { outcome: 'created_active', memberId: id };
    }
    const { sent, ...mail } = await confirmSignup(deps, {
      memberId: id,
      kind: 'subscribe',
      formId,
    });
    return {
      outcome: sent === 'rate_limited' ? 'rate_limited' : 'created_pending',
      memberId: id,
      ...mail,
    };
  }

  switch (member.status) {
    case 'pending': {
      // The same person trying again: refresh the latest touch, then resend.
      const merged = mergeSource(
        JSON.parse(member.source_json) as StoredSource,
        input.attribution,
        { formId, ref: null },
      );
      await run(
        db,
        'UPDATE members SET source_json = ?1, updated_at = ?2 WHERE id = ?3',
        JSON.stringify(merged),
        now,
        member.id,
      );
      const { sent, ...mail } = await confirmSignup(deps, {
        memberId: member.id,
        kind: 'subscribe',
        formId,
      });
      // Only when a mail went out, so repeated posts for one address can't grow the record.
      if (sent === 'sent' && input.consent) {
        await recordRepeatConsent(db, member.id, input.consent, now);
      }
      return { outcome: sent === 'sent' ? 'resent' : 'rate_limited', memberId: member.id, ...mail };
    }
    case 'unsubscribed': {
      // Coming back needs the Member's own confirm, whatever the form's opt-in setting.
      const { sent, ...mail } = await confirmSignup(deps, {
        memberId: member.id,
        kind: 'return',
        formId,
      });
      if (sent === 'sent' && input.consent) {
        await recordRepeatConsent(db, member.id, input.consent, now);
      }
      return {
        outcome: sent === 'sent' ? 'returning' : 'rate_limited',
        memberId: member.id,
        ...mail,
      };
    }
    default:
      return { outcome: 'ignored', memberId: member.id };
  }
}

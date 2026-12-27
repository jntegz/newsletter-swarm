// Privacy Center and incremental exports (Phase 7, part 5).
//
// Every minute: data requests that are `processing` (Member Center requests and approved ones)
// run through @swarm/engine privacy.ts; Channels that lost Members get a Circle refresh; people
// whose request was rejected or failed are told, and admins are reminded of failed ones (erasure
// markers of older forms are rewritten by the vault's cron, which holds the key). Every
// five minutes: due export destinations write to their buckets (export-sync.ts), and Privacy
// Center export files past their link's expiry are deleted. A destination that fails
// EXPORT_DESTINATION_NOTIFY_AFTER runs in a row emails the workspace's owners and admins once.
import { EXPORT_DESTINATION_NOTIFY_AFTER } from '@swarm/domain';
import { all } from '@swarm/db';
import {
  enqueueChannelCircleRefresh,
  jobQueue,
  linksFor,
  mailAdapter,
  purgeExpiredExports,
  runDueExportDestinations,
  runPrivacyRequests,
  sendRequestOutcomeNotices,
  pruneAddressConfirmations,
  type Fetcher,
} from '@swarm/engine';
import { createLogger } from '@swarm/runtime';
import type { JobsEnv } from '../env';
import { exportVault, privacyVault } from '../vault';

const log = createLogger({ service: 'jobs' });

/** fetch, wrapped: calling the bare global as a method throws "Illegal invocation" in workerd. */
const fetcher: Fetcher = (input, init) => fetch(input, init);

export async function runPrivacy(env: JobsEnv, now: number): Promise<void> {
  const mail = mailAdapter(env, env.PLATFORM_MAIL_DOMAIN);
  const deps = {
    db: env.DB,
    mail,
    links: linksFor(env),
    fieldKeys: privacyVault(env),
    captureOrigin: env.CAPTURE_ORIGIN.replace(/\/$/, ''),
    platformMailDomain: env.PLATFORM_MAIL_DOMAIN,
    exports: env.EXPORTS,
    now: () => now,
  };
  // A notice that can't be sent must not keep the segments of an erased person, or the rows
  // that hold a sealed address, waiting for as long as it fails.
  const work = separately();
  await work.run('data requests', async () => {
    const result = await runPrivacyRequests(deps, now);
    if (result.completed.length || result.failed.length) {
      log.info('privacy requests', { completed: result.completed.length, failed: result.failed });
    }
    for (const channelId of result.channelIds) {
      await work.run('segment refresh', () =>
        enqueueChannelCircleRefresh(env.DB, jobQueue(env.JOBS_QUEUE), channelId, { now }),
      );
    }
  });
  await work.run('request outcome notices', async () => {
    const outcomes = await sendRequestOutcomeNotices(
      {
        ...deps,
        notices: { mail, from: `notifications@${env.PLATFORM_MAIL_DOMAIN}` },
        appOrigin: env.APP_ORIGIN,
      },
      now,
    );
    if (outcomes.people || outcomes.admins) log.info('privacy request outcomes', outcomes);
  });
  await work.run('request page confirmations', async () => {
    // A day after they were used or expired (they hold a sealed address).
    const confirmations = await pruneAddressConfirmations(env.DB, now);
    if (confirmations) log.info('request page confirmations pruned', { rows: confirmations });
  });
  work.done();
}

/** Runs parts that don't depend on each other: a failure is logged and thrown once all have run. */
function separately() {
  const errors: unknown[] = [];
  return {
    run: async (part: string, work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (error) {
        log.error(`${part} failed`, { error: (error as Error)?.message ?? String(error) });
        errors.push(error);
      }
    },
    done: () => {
      if (!errors.length) return;
      throw new AggregateError(
        errors,
        errors.map((error) => (error as Error)?.message ?? String(error)).join('; '),
      );
    },
  };
}

export async function runExportDestinations(
  env: JobsEnv,
  now: number,
  fetch: Fetcher = fetcher,
): Promise<void> {
  const work = separately();
  await work.run('privacy export purge', async () => {
    const purged = await purgeExpiredExports(env.DB, env.EXPORTS, now);
    if (purged) log.info('privacy exports purged', { count: purged });
  });
  const outcomes = await runDueExportDestinations(
    { db: env.DB, vault: exportVault(env), fetch },
    now,
  );
  const mail = mailAdapter(env, env.PLATFORM_MAIL_DOMAIN);
  for (const outcome of outcomes) {
    if (outcome.ok) continue;
    log.warn('export destination failed', { id: outcome.id, error: outcome.error });
    if (outcome.failureCount !== EXPORT_DESTINATION_NOTIFY_AFTER) continue;
    const admins = await all<{ email: string }>(
      env.DB,
      `SELECT o.email FROM seats s JOIN operators o ON o.id = s.operator_id
        WHERE s.workspace_id = ?1 AND s.role IN ('owner', 'admin')`,
      outcome.workspaceId,
    );
    for (const admin of admins) {
      const notice = {
        category: 'export_destination_failing',
        from: { name: 'Swarm', address: `notifications@${env.PLATFORM_MAIL_DOMAIN}` },
        to: admin.email,
        subject: 'An export destination keeps failing',
        text: `Swarm could not write to one of your export destinations ${EXPORT_DESTINATION_NOTIFY_AFTER} times in a row. It keeps retrying on its schedule.\n\nLast error: ${outcome.error}\n\nCheck the bucket and keys in the publication's export destinations, and use "Test connection".\n`,
        html: `<p>Swarm could not write to one of your export destinations ${EXPORT_DESTINATION_NOTIFY_AFTER} times in a row. It keeps retrying on its schedule.</p><p>Last error: ${escape(outcome.error ?? '')}</p><p>Check the bucket and keys in the publication’s export destinations, and use “Test connection”.</p>`,
        tags: { workspace: outcome.workspaceId },
      };
      // The threshold is passed once, so an admin after a refused address has no other chance.
      await work.run('export destination notice', () => mail.send(notice));
    }
  }
  work.done();
}

const escape = (value: string) => value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

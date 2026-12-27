// Connecting and disconnecting a publication's payment account decides where its money goes, so it
// needs what a standing feed needs (docs/security.md "Payment accounts"): a fresh check with a
// factor of the operator's own, and an email to the other owners and admins.
import { first } from '@swarm/db';
import type { AuthContext, AppContext } from './context';
import { env } from './context';
import { loadFactors, requireFreshFactor } from './mfa';
import { noticeTeam } from './team-notice';

export const PAYMENT_STEP_UP =
  'Needs a second factor of your own proved in the last 10 minutes (403 `secondFactor: step_up_required`, or `factor_required` without one); the other owners and admins are emailed.';

export async function requirePaymentStepUp(c: AppContext, auth: AuthContext): Promise<void> {
  requireFreshFactor(auth, await loadFactors(env(c), auth.operatorId));
}

/** To the other owners and admins: an account was connected to, or removed from, a publication. */
export async function noticePaymentAccount(
  c: AppContext,
  access: { workspaceId: string; channelId: string; auth: AuthContext },
  what: 'connected' | 'disconnected',
  /** The account in words, such as "Stripe account acct_1". */
  account: string,
): Promise<void> {
  const channel = await first<{ name: string }>(
    env(c).DB,
    'SELECT name FROM channels WHERE id = ?1',
    access.channelId,
  );
  const name = channel?.name ?? 'a publication';
  await noticeTeam(
    env(c),
    c.get('log'),
    access.workspaceId,
    ['owner', 'admin'],
    {
      category: 'payment_account_changed',
      subject: `Payment account ${what}: ${name}`,
      heading: `Payment account ${what}`,
      lines: [
        what === 'connected'
          ? `${access.auth.email} connected the ${account} to “${name}”. Payments from its readers go to that account from now on.`
          : `${access.auth.email} disconnected the ${account} from “${name}”. Readers can’t pay through it any more.`,
        'If you did not expect this, check the account under Settings → Payments and talk to whoever made the change.',
      ],
      path: `/settings/payments?channel=${access.channelId}`,
      label: 'Review payments',
    },
    access.auth.operatorId,
  );
}

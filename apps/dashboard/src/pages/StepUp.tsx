// A fresh second-factor check before a sensitive change (step-up): factor changes in Settings →
// Security, anything that sets up standing access to a workspace's data (API keys, webhook
// endpoints, export destinations, OAuth apps and their consent), and where payments go. The API
// answers 403 `secondFactor: step_up_required`; the dialog verifies and retries the change.
// `factor_required` (no factor at all) is shown by ActionError, with the way to add one.
import type { SecondFactorStatus } from '@swarm/domain';
import { Button, Dialog, ErrorNotice } from '@swarm/ui/components';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { meQuery } from '../api/queries';
import { needsFactor, needsStepUp, useAfterVerify } from '../api/security';
import { VerifyForm } from './SecurityParts';

/**
 * Runs a sensitive change; when the server asks for a fresh check, shows the verify dialog and
 * retries the change once the operator has verified. Without `methods`, the signed-in operator's.
 */
export function useStepUp(methods?: SecondFactorStatus['methods']) {
  // Not useSession(): the OAuth consent page is outside the app's shell.
  const me = useQuery(meQuery);
  const own = methods ?? me.data?.secondFactor?.methods ?? [];
  const usable: SecondFactorStatus['methods'] = own.length ? own : ['totp'];
  const afterVerify = useAfterVerify();
  const pending = useRef<(() => Promise<unknown>) | null>(null);
  const [open, setOpen] = useState(false);

  const guard = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      if (!needsStepUp(error)) throw error;
      // A factor added in another tab since this one was opened: ask for that one.
      if (!own.length) await me.refetch();
      pending.current = action;
      setOpen(true);
    }
  };

  const dialog = (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title="Confirm it is you"
      description="This change needs a fresh check with your second factor."
      actions={
        <Button variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      }
    >
      {open && (
        <VerifyForm
          methods={usable}
          submitLabel="Confirm"
          onVerified={async (me) => {
            await afterVerify(me);
            setOpen(false);
            const action = pending.current;
            pending.current = null;
            await action?.();
          }}
        />
      )}
    </Dialog>
  );
  return { guard, dialog };
}

/** An error worth showing in a form: not the step-up request, which the dialog handles. */
export function formError<T>(error: T | null | undefined): T | null {
  return error == null || needsStepUp(error) ? null : error;
}

/**
 * Why a guarded change failed. Without a second factor it links to where one is added, in a new
 * tab, so what is typed here (or the app waiting for consent) is still there afterwards. `form`:
 * the fields show their own errors, so one about a field isn't said twice.
 */
export function ActionError({
  error,
  title,
  form = false,
}: {
  error: Error | null | undefined;
  title?: string;
  form?: boolean;
}) {
  const shown = formError(error);
  if (!shown) return null;
  if (needsFactor(shown)) {
    return (
      <ErrorNotice
        title="Add a second factor first"
        message={shown.message}
        action={
          <a href="/settings/security" target="_blank" rel="noopener" className="btn-ghost btn-sm">
            Open security settings<span className="sr-only"> (opens in a new tab)</span>
          </a>
        }
      />
    );
  }
  if (form && shown instanceof ApiError && shown.details.length) return null;
  return <ErrorNotice {...(title ? { title } : {})} message={shown.message} />;
}

// The check on public pages that email whatever address someone types (the Member Center link at
// /m, the data request page): Turnstile, or a question where there is no JavaScript to run it.
// The sign-up form has its own version, with the submitted values carried along (routes/subscribe).
import { env, type AppContext } from './context';
import { newChallenge, readChallenge, verifyTurnstile } from './guard';
import { h } from './pages';

export const CHALLENGE_FAILED = 'We could not check that you are a person. Try again.';

/**
 * The page's form, twice: with Turnstile, and inside <noscript> with a question. `scope` is what
 * the check is for, so one passed here can't be spent on another page. Render the page with
 * `turnstile: true`.
 */
export async function challengeForms(
  c: AppContext,
  scope: string,
  form: { action: string; fields: string; button: string },
): Promise<string> {
  const e = env(c);
  const challenge = await newChallenge(e, scope, null, null);
  const action = h(form.action);
  return `<noscript><style>#with-script{display:none}</style></noscript>
<form id="with-script" method="post" action="${action}">${form.fields}
<div class="cf-turnstile" data-sitekey="${h(e.TURNSTILE_SITE_KEY)}" data-action="subscribe" data-cdata="${h(scope)}"></div>
<button type="submit">${h(form.button)}</button></form>
<noscript><form method="post" action="${action}">${form.fields}
<input type="hidden" name="_challenge" value="${h(challenge.token)}">
<label>${h(challenge.question)} Answer in digits.<input type="text" name="answer" inputmode="numeric" autocomplete="off" required maxlength="4"></label>
<button type="submit">${h(form.button)}</button></form></noscript>`;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Whether a post from challengeForms passed its check. An answered question is used up. */
export async function challengePassed(
  c: AppContext,
  scope: string,
  body: Record<string, unknown>,
): Promise<boolean> {
  const e = env(c);
  const token = text(body._challenge);
  const read = token ? await readChallenge(e, scope, token) : null;
  if (await read?.solved(text(body.answer))) return true;
  return verifyTurnstile(
    e,
    text(body['cf-turnstile-response']),
    c.req.header('cf-connecting-ip'),
    scope,
  );
}

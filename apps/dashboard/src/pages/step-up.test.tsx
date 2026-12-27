// OAuth apps, their consent, and where payments go: the API wants a fresh second-factor check for
// each. The dialog asks for it and the change then goes through by itself; someone with no second
// factor is told so, with the way to add one.
import '../testing/dom';
import type { AuthorizeParams } from '@swarm/domain';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keys } from '../api/queries';
import { CurrentChannelProvider } from '../channel';
import {
  CH,
  CHANNEL,
  ME,
  Refusal,
  WS,
  fakeApi,
  hex,
  openPage,
  testClient,
  type Call,
} from '../testing/app';
import { win } from '../testing/dom';
import { click, settle, type, until } from '../testing/mount';
import { stashConsentParams, stashedConsentParams } from './consent-params';
import { OAuthAppsSettings } from './OAuthApps';
import { OAuthConsentPage } from './OAuthConsent';
import { PaymentsSettings } from './Payments';
import { WebhooksSettings } from './Webhooks';

type Page = Awaited<ReturnType<typeof openPage>>;

const WITH_FACTOR = { ...ME, secondFactor: { state: 'ok', methods: ['totp'] } };
const PARAMS = {
  client_id: 'client-1',
  redirect_uri: 'https://app.example.com/callback',
} as unknown as AuthorizeParams;
const APP = {
  id: `oa_${hex(1)}`,
  name: 'Reader app',
  clientId: 'client-1',
  clientType: 'confidential',
  homepageUrl: null,
  redirectUris: ['https://app.example.com/callback'],
  scopes: ['channels:read'],
  createdAt: '2026-12-01T12:00:00.000Z',
};
const CONSENT = {
  app: {
    name: 'Reader app',
    homepageUrl: null,
    clientId: 'client-1',
    registeredBy: 'Example Press',
    redirectHost: 'app.example.com',
    verified: true,
    clientHost: null,
    localRedirect: false,
  },
  resource: 'api',
  scopes: [{ scope: 'channels:read', label: 'Read publications' }],
  workspaces: [{ id: WS, name: 'Example Press', channels: [] }],
};
const stripe = (connected: boolean, patch: object = {}) => ({
  available: true,
  connectAvailable: false,
  keyAvailable: false,
  connected,
  state: connected ? 'connected' : 'not_connected',
  stripeAccountId: connected ? 'acct_1' : null,
  taxEnabled: false,
  graceDays: 7,
  defaultCurrency: null,
  connectedAt: '2026-12-01T12:00:00.000Z',
  keyLast4: null,
  ...patch,
});
const paypal = (connected: boolean) => ({
  available: true,
  connected,
  mode: 'live',
  secretLast4: '1234',
  unfinishedEvents: 0,
});

/** The field under this label. */
const field = (page: Page, label: string) => {
  const found = page.container
    .all((el) => el.tagName === 'LABEL')
    .find((el) => el.textContent.startsWith(label));
  const id = found?.getAttribute('for');
  const input = id ? page.container.all((el) => el.id === id)[0] : undefined;
  if (!input) throw new Error(`No field "${label}".`);
  return input;
};
const press = async (page: Page, name: string) => click(await until(() => page.button(name)));

const payments = <PaymentsSettings search={{ channel: CH }} />;
const base = `/api/v1/channels/${CH}/payments`;

interface Change {
  what: string;
  page: ReactNode;
  answers?: Record<string, unknown>;
  /** What the person does, up to the button that sends the change. */
  act: (page: Page) => Promise<unknown>;
  request: string;
  answer: unknown;
  /** What shows that it went through. */
  done: (page: Page) => void;
}

const CHANGES: Change[] = [
  {
    what: 'allowing an app on the consent page',
    page: <OAuthConsentPage params={PARAMS} />,
    act: (page) => press(page, 'Allow'),
    request: 'POST /api/v1/oauth/consent',
    answer: { redirectUrl: 'https://app.example.com/callback?code=1' },
    done: () =>
      expect(win.location.assign).toHaveBeenCalledWith('https://app.example.com/callback?code=1'),
  },
  {
    what: 'registering an OAuth app',
    page: <OAuthAppsSettings />,
    act: async (page) => {
      await press(page, 'Register an app');
      await type(field(page, 'App name'), 'New app');
      await type(field(page, 'Redirect URIs'), 'https://new.example.com/callback');
      await press(page, 'Register');
    },
    request: `POST /api/v1/workspaces/${WS}/oauth-apps`,
    answer: { app: { ...APP, name: 'New app' }, clientSecret: 'the-new-secret' },
    done: (page) => expect(field(page, 'Client secret').value).toBe('the-new-secret'),
  },
  {
    what: 'changing an OAuth app',
    page: <OAuthAppsSettings />,
    act: async (page) => {
      await press(page, 'Edit');
      await type(field(page, 'Redirect URIs'), 'https://moved.example.com/callback');
      await press(page, 'Save');
    },
    request: `PATCH /api/v1/workspaces/${WS}/oauth-apps/${APP.id}`,
    answer: APP,
    done: (page) => expect(page.text()).not.toContain('Edit Reader app'),
  },
  {
    what: 'replacing an app’s secret',
    page: <OAuthAppsSettings />,
    act: (page) => press(page, 'Replace secret'),
    request: `POST /api/v1/workspaces/${WS}/oauth-apps/${APP.id}/rotate-secret`,
    answer: { app: APP, clientSecret: 'the-next-secret' },
    done: (page) => expect(field(page, 'Client secret').value).toBe('the-next-secret'),
  },
  {
    what: 'connecting Stripe',
    page: payments,
    answers: { [base]: stripe(false, { connectAvailable: true }) },
    act: (page) => press(page, 'Connect Stripe'),
    request: `POST ${base}/connect`,
    answer: { url: 'https://connect.stripe.com/start' },
    done: () =>
      expect(win.location.assign).toHaveBeenCalledWith('https://connect.stripe.com/start'),
  },
  {
    what: 'adding a Stripe key',
    page: payments,
    answers: { [base]: stripe(false, { keyAvailable: true }) },
    act: async (page) => {
      await until(() => page.button('Add Stripe'));
      await type(field(page, 'Restricted key'), 'rk_test_1');
      await press(page, 'Add Stripe');
    },
    request: `PUT ${base}/stripe-key`,
    answer: stripe(true),
    done: (page) => expect(page.text()).toContain('acct_1'),
  },
  {
    what: 'disconnecting Stripe',
    page: payments,
    answers: { [base]: stripe(true) },
    act: async (page) => {
      await press(page, 'Disconnect Stripe');
      await press(page, 'Disconnect');
    },
    request: `POST ${base}/disconnect`,
    answer: stripe(false),
    done: (page) => expect(page.text()).not.toContain('acct_1'),
  },
  {
    what: 'connecting PayPal',
    page: payments,
    answers: { [`${base}/paypal`]: paypal(false) },
    act: async (page) => {
      await until(() => page.button('Connect PayPal'));
      await type(field(page, 'Client ID'), 'paypal-client');
      await type(field(page, 'Secret'), 'paypal-secret');
      await press(page, 'Connect PayPal');
    },
    request: `PUT ${base}/paypal`,
    answer: paypal(true),
    done: (page) => expect(page.text()).toContain('Connected in live mode'),
  },
  {
    what: 'disconnecting PayPal',
    page: payments,
    answers: { [`${base}/paypal`]: paypal(true) },
    act: (page) => press(page, 'Disconnect PayPal'),
    request: `DELETE ${base}/paypal`,
    answer: paypal(false),
    done: (page) => expect(page.button('Connect PayPal')).toBeTruthy(),
  },
];

const refusal = (message: string, detail: string) =>
  new Refusal(403, 'forbidden', message, [{ path: 'secondFactor', message: detail }]);
const STEP_UP = refusal('Confirm it is you with your second factor first.', 'step_up_required');
const NO_FACTOR = refusal(
  'Add a passkey or an authenticator app to your account before setting this up.',
  'factor_required',
);

async function open(change: Change, refuse: Refusal, me: object = ME) {
  let verified = false;
  const name = (call: Call) => `${call.method} ${call.path}`;
  const calls = fakeApi((call) => {
    if (name(call) === change.request) return verified ? change.answer : refuse;
    if (call.path === '/api/v1/auth/session') return me;
    if (call.path === '/api/v1/auth/second-factor/totp') {
      verified = true;
      return me;
    }
    if (call.path.startsWith('/api/v1/oauth/consent')) return CONSENT;
    if (call.path.endsWith('/oauth-apps')) return [APP];
    if (call.path.endsWith('/oauth-grants')) return [];
    if (call.path === base || call.path === `${base}/paypal`) {
      return change.answers?.[call.path] ?? (call.path === base ? stripe(false) : paypal(false));
    }
    return undefined;
  });
  const client = testClient();
  client.setQueryData(keys.channels(WS), [CHANNEL]);
  client.setQueryData(keys.channel(CH), CHANNEL);
  const page = await openPage(<CurrentChannelProvider>{change.page}</CurrentChannelProvider>, {
    client,
  });
  const sent = () => calls.filter((call) => name(call) === change.request);
  return { page, sent };
}

/** The code field is only there while the check is asked for. */
const codeField = (page: Page) =>
  page.container.all((el) => el.getAttribute('autocomplete') === 'one-time-code')[0] ?? null;

beforeEach(() => {
  win.location.assign = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

describe.each(CHANGES)('$what', (change) => {
  it('asks for the second factor, then goes through with what was entered', async () => {
    const { page, sent } = await open(change, STEP_UP, WITH_FACTOR);
    await change.act(page);
    const code = await until(() => {
      const input = codeField(page);
      if (!input) throw new Error('No check was asked for.');
      return input;
    });
    // The request for a check isn't an error: only the dialog speaks.
    expect(page.text()).not.toContain('Confirm it is you with your second factor first.');
    await type(code, '123456');
    await press(page, 'Confirm');
    await until(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]?.body).toEqual(sent()[0]?.body);
    await until(() => change.done(page));
    expect(codeField(page)).toBeNull();
    await page.unmount();
  });

  it('says to add a second factor when there is none, and where', async () => {
    const { page, sent } = await open(change, NO_FACTOR);
    await change.act(page);
    const link = await until(() => page.link('Open security settings (opens in a new tab)'));
    expect(link.getAttribute('href')).toBe('/settings/security');
    // A new tab, so what was typed here is still there afterwards.
    expect(link.getAttribute('target')).toBe('_blank');
    expect(page.text()).toContain(NO_FACTOR.message);
    expect(codeField(page)).toBeNull();
    expect(sent()).toHaveLength(1);
    await page.unmount();
  });
});

describe('the consent page', () => {
  it('keeps the request until the decision is stored', async () => {
    stashConsentParams(PARAMS);
    const { page } = await open(CHANGES[0]!, STEP_UP, WITH_FACTOR);
    await press(page, 'Allow');
    await until(() => expect(codeField(page)).not.toBeNull());
    expect(stashedConsentParams()).toEqual(PARAMS);
    await type(codeField(page)!, '123456');
    await press(page, 'Confirm');
    await until(() => expect(win.location.assign).toHaveBeenCalled());
    await settle();
    expect(stashedConsentParams()).toBeNull();
    await page.unmount();
  });
});

it('asks for a factor that was added in another tab since the page opened', async () => {
  const added = { ...ME, secondFactor: { state: 'ok', methods: ['recovery'] } };
  const { page } = await open(CHANGES[0]!, STEP_UP, added);
  await press(page, 'Allow');
  await until(() => expect(field(page, 'Recovery code')).toBeTruthy());
  await page.unmount();
});

it('says so in a form that already asked for the check: a webhook endpoint', async () => {
  fakeApi((call) => (call.method === 'POST' ? NO_FACTOR : []));
  const page = await openPage(<WebhooksSettings />);
  await press(page, 'Add endpoint');
  await type(field(page, 'URL'), 'https://hooks.example.com/swarm');
  await click(page.buttons().filter((el) => el.textContent === 'Add endpoint')[1]!);
  await until(() => page.link('Open security settings (opens in a new tab)'));
  expect(page.text()).toContain(NO_FACTOR.message);
  await page.unmount();
});

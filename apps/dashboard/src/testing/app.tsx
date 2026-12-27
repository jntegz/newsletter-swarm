// Opens a component as a page of the app for a test: the real router (in memory) and query client,
// a signed-in owner, the shell's leave guard, and an API that answers what the test says. Import
// './dom' first in the test.
import type { Channel, Me } from '@swarm/domain';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  useRouterState,
} from '@tanstack/react-router';
import { act, type ReactNode } from 'react';
import { vi } from 'vitest';
import { keys } from '../api/queries';
import { SessionProvider } from '../session';
import { LeaveGuard } from '../shell/unsaved';
import { mount } from './mount';

export const hex = (n: number) => String(n).padStart(32, '0');
export const WS = `ws_${hex(1)}`;
export const CH = `ch_${hex(2)}`;

export const ME: Me = {
  operator: {
    id: `op_${hex(3)}`,
    email: 'owner@example.com',
    name: 'Owner Example',
  } as Me['operator'],
  workspaces: [{ id: WS, name: 'Example Press', slug: 'example', role: 'owner' }] as never,
  sessionId: `ses_${hex(4)}`,
  instanceAdmin: true,
};

export const CHANNEL = {
  id: CH,
  workspaceId: WS,
  slug: 'daily',
  name: 'The Daily',
  description: null,
  branding: { accentColor: null, logoMediaId: null },
  status: 'active',
  role: 'owner',
} as unknown as Channel;

export interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** An answer other than 200. */
export class Refusal {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
    readonly details: { path: string; message: string }[] = [],
  ) {}
}

/**
 * Answers the API with `answer`, which gives the data, a Refusal, or a promise of either.
 * undefined is a 404. Returns every call made, in order.
 */
export function fakeApi(answer: (call: Call) => unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const call = {
      method: init.method ?? 'GET',
      path,
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    const data = (await answer(call)) ?? new Refusal(404, 'not_found', `No answer for ${path}`);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (!(data instanceof Refusal)) return json(200, { data });
    const { status, code, message, details } = data;
    return json(status, { error: { code, message, details } });
  });
  return calls;
}

/** A promise a test settles when it wants to: a request that is still on its way. */
export function later<T>() {
  let arrive: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => (arrive = resolve));
  return { promise, arrive };
}

export function testClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 15_000 } },
  });
}

function Elsewhere() {
  return <p>Another page: {useRouterState({ select: (s) => s.location.pathname })}</p>;
}

/** Mounts `page` at /here; every other address shows "Another page". `shell`: it has its own guard. */
export async function openPage(
  page: ReactNode,
  { client = testClient(), shell = false }: { client?: QueryClient; shell?: boolean } = {},
) {
  client.setQueryData(keys.me, ME);
  const root = createRootRoute({
    component: () => (
      <SessionProvider>
        <Outlet />
        {!shell && <LeaveGuard />}
      </SessionProvider>
    ),
  });
  const here = createRoute({ getParentRoute: () => root, path: '/here', component: () => page });
  const elsewhere = createRoute({ getParentRoute: () => root, path: '$', component: Elsewhere });
  const router = createRouter({
    routeTree: root.addChildren([here, elsewhere]),
    history: createMemoryHistory({ initialEntries: ['/here'] }),
  });
  const mounted = await mount(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return {
    ...mounted,
    client,
    at: () => router.state.location.pathname,
    /** Follows a link to `to`. */
    goTo: (to: string) => act(async () => router.history.push(to)),
  };
}

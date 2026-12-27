import '@fontsource-variable/atkinson-hyperlegible-next';
import '@fontsource-variable/atkinson-hyperlegible-next/wght-italic.css';
import '@fontsource-variable/atkinson-hyperlegible-mono';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ApiError, onUnauthorized } from './api/client';
import { keys } from './api/queries';
import { createAppRouter } from './router';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      // Do not retry answers the server meant: missing, forbidden, invalid.
      retry: (count, error) =>
        !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
    },
  },
});
const router = createAppRouter(queryClient);

const PUBLIC = ['/sign-in', '/invite'];

// A session that expires mid-use sends the operator to sign in and back afterwards; one that
// still owes a second factor (mfa_required) goes to the second-factor step instead.
onUnauthorized((code) => {
  const { pathname, href } = router.state.location;
  if (PUBLIC.some((path) => pathname.startsWith(path))) return;
  void queryClient.invalidateQueries({ queryKey: keys.me });
  if (code === 'mfa_required') {
    // Not held up by unsaved work: every request on the page would be refused and ask again.
    void router.navigate({
      to: '/sign-in/verify',
      search: { return: href },
      ignoreBlocker: true,
    });
    return;
  }
  queryClient.removeQueries({ queryKey: keys.me });
  void router.navigate({ to: '/sign-in', search: { return: href }, ignoreBlocker: true });
});

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

async function start(at: HTMLElement) {
  // Development only: ?mock=1 answers the API with canned data. In place before the first request.
  if (import.meta.env.DEV) (await import('./dev/mockApi')).installMockApi();
  // The first page's code starts on its way now, not once the session check has come back.
  const [firstPage] = router.getMatchedRoutes(router.latestLocation.pathname);
  for (const route of firstPage) void route.options.component?.preload?.();
  createRoot(at).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

void start(root);

// Leaving the design studio right after a change: the draft saves as the studio closes, so the
// person isn't asked. Closing the tab in that moment would lose it, so the browser still asks.
import '../testing/dom';
import { BUILT_IN_THEMES } from '@swarm/site-themes/themes';
import { afterEach, expect, it, vi } from 'vitest';
import { keys } from '../api/queries';
import { ToastProvider } from '../shell/toast';
import { CH, CHANNEL, fakeApi, openPage, testClient } from '../testing/app';
import { asksBeforeUnload, click, settle, until } from '../testing/mount';
import SiteDesign from './DesignStudio';
import { useStudio } from './studio';

vi.mock('../pages/SiteStudio', () => ({
  useSiteStudio: () => ({
    channel: CHANNEL,
    settings: { url: 'https://daily.example.com' },
    canEdit: true,
    canAdmin: true,
  }),
}));
vi.mock('./PreviewFrame', () => ({ PreviewFrame: () => null }));
vi.mock('./TemplatePanel', () => ({
  TemplatePanel: function Panel() {
    const { draft } = useStudio();
    return (
      <button type="button" onClick={() => draft.change((design) => ({ ...design }))}>
        Change the draft
      </button>
    );
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('saves the draft without a question when the person goes to another page', async () => {
  const theme = Object.values(BUILT_IN_THEMES)[0]!;
  const calls = fakeApi((call) => {
    if (call.path.endsWith('/site/design') && call.method === 'GET') {
      return { draft: { theme: theme.id }, published: null, problems: [], themes: [theme] };
    }
    if (call.method === 'PUT') return { problems: [] };
    return undefined;
  });
  const client = testClient();
  client.setQueryData(keys.channelFlags(CH), { flags: { site_templates: true } });
  const page = await openPage(
    <ToastProvider>
      <SiteDesign search={{}} onSearch={() => {}} />
    </ToastProvider>,
    { client },
  );
  await click(await until(() => page.button('Change the draft')));
  expect(asksBeforeUnload()).toBe(true);
  const saves = () => calls.filter((call) => call.method === 'PUT').length;
  expect(saves()).toBe(0);
  await page.goTo('/dispatches');
  await settle(20);
  expect(page.at()).toBe('/dispatches');
  expect(saves()).toBe(1);
  await page.unmount();
});

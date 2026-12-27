// A page stays on screen while the code of the next one loads, so its buttons can still be pressed.
// A post created that way opens too, even though the page with the button is gone by then.
import '../testing/dom';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelsQuery } from '../api/queries';
import { CurrentChannelProvider } from '../channel';
import { OverviewPage } from '../Overview';
import {
  CH,
  CHANNEL,
  Refusal,
  WS,
  fakeApi,
  hex,
  later,
  openPage,
  testClient,
} from '../testing/app';
import { click, until } from '../testing/mount';
import { NewPostMenu } from './NewPostMenu';

afterEach(() => vi.unstubAllGlobals());

const POST = `dp_${hex(7)}`;

/** Opens `page`; creating a post is answered when the test says so. */
async function open(page: ReactNode) {
  const created = later<unknown>();
  const calls = fakeApi((call) => {
    if (call.method === 'POST' && call.path === `/api/v1/channels/${CH}/dispatches`)
      return created.promise;
    return [];
  });
  const client = testClient();
  client.setQueryData(channelsQuery(WS).queryKey, [CHANNEL]);
  return { created, calls, page: await openPage(page, { client }) };
}
type Page = Awaited<ReturnType<typeof openPage>>;
/** The button whose text starts with `name`: the menu's say more below it. */
const press = async (page: Page, name: string) => {
  const button = await until(() => {
    const found = page.buttons().find((b) => b.textContent.trim().startsWith(name));
    expect(found, name).toBeDefined();
    return found!;
  });
  await click(button);
};
const creates = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST').length;

describe.each([
  { from: 'the New post menu', page: <NewPostMenu channel={CHANNEL} />, button: 'Blank post' },
  {
    from: 'the first post on Home',
    page: (
      <CurrentChannelProvider>
        <OverviewPage preview="first-run" onPreview={() => undefined} />
      </CurrentChannelProvider>
    ),
    button: 'Write your first post',
  },
])('a new post from $from', ({ page: element, button }) => {
  it('opens when the page with the button is gone before the answer', async () => {
    const { created, calls, page } = await open(element);
    await press(page, button);
    expect(creates(calls)).toBe(1);
    await page.goTo('/posts');
    expect(page.at()).toBe('/posts');

    created.arrive({ id: POST, channelId: CH });
    await until(() => expect(page.at()).toBe(`/dispatches/${POST}`));
  });

  it('says why when it isn’t created, and stays', async () => {
    const { created, page } = await open(element);
    await press(page, button);
    created.arrive(new Refusal(503, 'unavailable', 'Try again shortly.'));
    await until(() => expect(page.text()).toContain('Try again shortly.'));
    expect(page.at()).toBe('/here');
  });
});

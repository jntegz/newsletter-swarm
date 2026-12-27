// The post editor opens from a copy read for this visit, never from an older one still in memory,
// and once it is open nothing that happens to that copy takes it away.
import '../testing/dom';
import type { Dispatch } from '@swarm/domain';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '../api/queries';
import { dispatchQuery } from '../api/send';
import { CurrentChannelProvider } from '../channel';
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
  type Call,
} from '../testing/app';
import { click, settle, type, until } from '../testing/mount';
import { EditorPage } from './Editor';

/** Whether the body could be typed in, for each time it was drawn. */
const editable = vi.hoisted(() => [] as (boolean | undefined)[]);

// The rich text itself isn't needed here: the subject opens from the same copy and saves with it.
vi.mock('@tiptap/react', async (original) => ({
  ...(await original<object>()),
  EditorContent: () => null,
  useEditorState: () => null,
  useEditor: (options: { editable?: boolean }) => {
    editable.push(options.editable);
    return null;
  },
}));
vi.mock('../send/SendRoute', () => ({ SendRoute: () => null }));

const ID = `di_${hex(8)}`;
const post = (subject: string, patch: Partial<Dispatch> = {}) =>
  ({
    id: ID,
    channelId: CH,
    kind: 'broadcast',
    status: 'draft',
    subject,
    preheader: '',
    content: { type: 'doc', content: [] },
    coverImage: null,
    audience: { include: [], exclude: [] },
    warnings: [],
    html: '',
    senderIdentityId: null,
    ...patch,
  }) as unknown as Dispatch;

async function openPost(cached: Dispatch | null, answer: (call: Call) => unknown) {
  const calls = fakeApi((call) => {
    if (call.path === `/api/v1/dispatches/${ID}`) return answer(call);
    if (call.path.endsWith('/flags')) return { flags: {} };
    if (call.path.includes(`/dispatches/${ID}/`)) return undefined;
    return [];
  });
  const client = testClient();
  client.setQueryData(keys.channels(WS), [CHANNEL]);
  client.setQueryData(keys.channel(CH), CHANNEL);
  if (cached) client.setQueryData(dispatchQuery(ID).queryKey, cached);
  const visit = () =>
    openPage(
      <CurrentChannelProvider>
        <EditorPage dispatchId={ID} />
      </CurrentChannelProvider>,
      { client },
    );
  return { visit, calls, client, page: await visit() };
}

type Page = Awaited<ReturnType<typeof openPage>>;
const subject = (page: Page) => page.container.all((el) => el.tagName === 'TEXTAREA')[0];
const opened = (page: Page) =>
  until(() => {
    const field = subject(page);
    if (!field) throw new Error('The editor has not opened.');
    return field;
  });
const loading = (page: Page) =>
  page.container.all((el) => el.getAttribute('aria-label') === 'Loading the post').length > 0;
const saves = (calls: Call[]) =>
  calls.filter((call) => call.method === 'PATCH').map((call) => (call.body as Dispatch).subject);

afterEach(() => {
  vi.unstubAllGlobals();
  editable.length = 0;
});

describe('opening a post', () => {
  it('shows the newer text, not the copy in memory', async () => {
    const answer = later<Dispatch>();
    const { page } = await openPost(post('Written this morning'), () => answer.promise);
    await settle();
    expect(subject(page)).toBeUndefined();
    expect(loading(page)).toBe(true);
    answer.arrive(post('Changed on my phone'));
    expect((await opened(page)).value).toBe('Changed on my phone');
    await page.unmount();
  });

  it('can be typed in from the moment it shows, before the publication itself is read', async () => {
    const list = later<unknown>();
    fakeApi((call) => {
      if (call.path === `/api/v1/dispatches/${ID}`) return post('A new post');
      if (call.path === `/api/v1/workspaces/${WS}/channels`) return list.promise;
      if (call.path === `/api/v1/channels/${CH}`) return new Promise(() => {});
      if (call.path.includes(`/dispatches/${ID}/`)) return undefined;
      return call.path.endsWith('/flags') ? { flags: {} } : [];
    });
    const page = await openPage(
      <CurrentChannelProvider>
        <EditorPage dispatchId={ID} />
      </CurrentChannelProvider>,
    );
    await settle();
    // Nobody knows yet whether this person may write, so there is nothing to type into.
    expect(subject(page)).toBeUndefined();
    expect(loading(page)).toBe(true);
    list.arrive([CHANNEL]);
    await opened(page);
    expect(new Set(editable)).toEqual(new Set([true]));
    await page.unmount();
  });

  it('says so when the post can’t be read, instead of opening the old copy', async () => {
    let down = true;
    const { page } = await openPost(post('Written this morning'), () =>
      down ? new Refusal(503, 'unavailable', 'Swarm is not available.') : post('Read at last'),
    );
    await until(() => page.button('Try again'));
    expect(subject(page)).toBeUndefined();
    expect(page.text()).toContain('Swarm is not available.');
    down = false;
    await click(page.button('Try again'));
    expect((await opened(page)).value).toBe('Read at last');
    await page.unmount();
  });

  it('keeps the open editor, and what is typed in it, through later refetches', async () => {
    let answer: unknown = post('First');
    const { page, client } = await openPost(null, () => answer);
    const field = await opened(page);
    await type(field, 'Being typed');
    const refetch = async () => {
      await act(() => client.refetchQueries({ queryKey: dispatchQuery(ID).queryKey, exact: true }));
      await settle();
    };
    answer = new Refusal(503, 'unavailable', 'Swarm is not available.');
    await refetch();
    expect(subject(page)).toBe(field);
    answer = post('Someone else’s');
    await refetch();
    expect(subject(page)).toBe(field);
    expect(field.value).toBe('Being typed');
    expect(client.getQueryData<Dispatch>(dispatchQuery(ID).queryKey)?.subject).toBe(
      'Someone else’s',
    );
    await page.unmount();
  });

  it('waits for its own last save when the person comes straight back', async () => {
    let stored = post('First');
    const saving = later<void>();
    const { visit, page, calls } = await openPost(null, async (call) => {
      if (call.method !== 'PATCH') return stored;
      await saving.promise;
      stored = { ...stored, ...(call.body as Partial<Dispatch>) };
      return stored;
    });
    await type(await opened(page), 'Typed just before leaving');
    await page.unmount();
    expect(saves(calls)).toEqual(['Typed just before leaving']);

    const back = await visit();
    await settle(20);
    expect(subject(back)).toBeUndefined();
    saving.arrive();
    expect((await opened(back)).value).toBe('Typed just before leaving');
    await back.unmount();
  });
});

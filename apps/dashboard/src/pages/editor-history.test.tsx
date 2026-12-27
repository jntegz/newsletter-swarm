// The post's history is a long list behind More options: it is read when someone opens that, not
// with the editor and after every autosave.
import '../testing/dom';
import type { Dispatch } from '@swarm/domain';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { keys } from '../api/queries';
import { CurrentChannelProvider } from '../channel';
import { CH, CHANNEL, WS, fakeApi, hex, openPage, testClient } from '../testing/app';
import { FakeEvent } from '../testing/dom';
import { settle, type, until } from '../testing/mount';
import { EditorPage } from './Editor';

vi.mock('@tiptap/react', async (original) => ({
  ...(await original<object>()),
  EditorContent: () => null,
  useEditorState: () => null,
  useEditor: () => null,
}));
vi.mock('../send/SendRoute', () => ({ SendRoute: () => null }));

const ID = `di_${hex(15)}`;
const post = {
  id: ID,
  channelId: CH,
  kind: 'broadcast',
  status: 'draft',
  subject: 'Issue 1',
  preheader: '',
  content: { type: 'doc', content: [] },
  coverImage: null,
  audience: { include: [], exclude: [] },
  warnings: [],
  html: '',
  senderIdentityId: null,
  updatedAt: '2026-12-01T12:00:00.000Z',
} as unknown as Dispatch;
const revision = { id: `rv_${hex(1)}`, name: 'Before the edit', updatedAt: post.updatedAt };

afterEach(() => vi.unstubAllGlobals());

it('is read when More options opens, and again after a save only while it is open', async () => {
  const calls = fakeApi((call) => {
    if (call.path === `/api/v1/dispatches/${ID}`) return { ...post, ...(call.body as object) };
    if (call.path.endsWith('/revisions')) return [{ ...revision, createdBy: null }];
    if (call.path.endsWith('/flags')) return { flags: {} };
    if (call.path.includes(`/dispatches/${ID}/`)) return undefined;
    return [];
  });
  const reads = () => calls.filter((call) => call.path.endsWith('/revisions')).length;
  const saves = () => calls.filter((call) => call.method === 'PATCH').length;
  const client = testClient();
  client.setQueryData(keys.channels(WS), [CHANNEL]);
  client.setQueryData(keys.channel(CH), CHANNEL);
  const page = await openPage(
    <CurrentChannelProvider>
      <EditorPage dispatchId={ID} />
    </CurrentChannelProvider>,
    { client },
  );
  const subject = await until(() => {
    const field = page.container.all((el) => el.tagName === 'TEXTAREA')[0];
    if (!field) throw new Error('The editor has not opened.');
    return field;
  });
  const saved = async (text: string) => {
    const before = saves();
    await type(subject, text);
    await until(() => expect(saves()).toBe(before + 1));
    await settle(20);
  };
  await saved('Issue 2');
  expect(reads()).toBe(0);

  const options = page.container
    .all((el) => el.tagName === 'DETAILS')
    .find((el) => el.textContent.includes('More options'))!;
  const toggle = (open: boolean) =>
    act(async () => {
      (options as unknown as { open: boolean }).open = open;
      options.dispatchEvent(new FakeEvent('toggle'));
    });
  await toggle(true);
  await until(() => expect(page.text()).toContain('Before the edit'));
  expect(reads()).toBe(1);
  await saved('Issue 3');
  expect(reads()).toBe(2);
  await toggle(false);
  await saved('Issue 4');
  expect(reads()).toBe(2);
  await page.unmount();
});

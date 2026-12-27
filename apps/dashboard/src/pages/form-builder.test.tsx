// The form builder's autosave: one save for a burst of typing, a calm retry when a save fails, an
// invalid draft that is never sent, and nothing lost on the way out.
import '../testing/dom';
import type { CaptureForm } from '@swarm/domain';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../capture/config';
import { captureFormQuery } from '../api/capture';
import { keys } from '../api/queries';
import {
  CH,
  CHANNEL,
  Refusal,
  fakeApi,
  hex,
  later,
  openPage,
  testClient,
  type Call,
} from '../testing/app';
import { asksBeforeUnload, click, type } from '../testing/mount';
import { FormBuilderPage } from './FormBuilder';

const ID = `cf_${hex(9)}`;
const form = (patch: Partial<CaptureForm> = {}) =>
  ({
    id: ID,
    channelId: CH,
    name: 'Footer form',
    kind: 'form',
    status: 'draft',
    version: 2,
    draft: defaultConfig(),
    published: null,
    ...patch,
  }) as unknown as CaptureForm;

const patches = (calls: Call[]) => calls.filter((call) => call.method === 'PATCH');
const names = (calls: Call[]) => patches(calls).map((call) => (call.body as CaptureForm).name);

async function openBuilder(
  answerPatch: (call: Call) => unknown,
  answerRead: () => unknown = () => form(),
) {
  const calls = fakeApi((call) => {
    if (call.method === 'PATCH') return answerPatch(call);
    if (call.method === 'GET' && call.path.endsWith(`/capture-forms/${ID}`)) return answerRead();
    if (call.path.endsWith('/versions'))
      return [
        { version: 1, publishedAt: '2026-12-01', config: defaultConfig(), publishedBy: null },
      ];
    if (call.path.endsWith('/restore')) return form({ name: 'Restored' });
    if (call.method === 'DELETE') return {};
    if (call.path.endsWith('/member-fields') || call.path.endsWith('/seats')) return [];
    return undefined;
  });
  const client = testClient();
  // Still in memory from an earlier visit.
  client.setQueryData(captureFormQuery(ID).queryKey, form({ name: 'An older name' }));
  client.setQueryData(keys.channel(CH), CHANNEL);
  const visit = () => openPage(<FormBuilderPage formId={ID} />, { client });
  const page = await visit();
  await pass(0);
  const nameIn = (where: typeof page) => where.container.querySelector('#form-name');
  return { page, calls, visit, nameIn, name: () => nameIn(page)! };
}

const saved = (call: Call) => form(call.body as Partial<CaptureForm>);
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('opening a signup form', () => {
  it('shows the newer draft, not the copy in memory', async () => {
    const answer = later<CaptureForm>();
    const { page, name, nameIn } = await openBuilder(saved, () => answer.promise);
    expect(nameIn(page)).toBeFalsy();
    await act(async () => answer.arrive(form({ name: 'Changed on my phone' })));
    await pass(0);
    expect(name().value).toBe('Changed on my phone');
    await page.unmount();
  });

  it('waits for its own last save when the person comes straight back', async () => {
    let stored = form();
    const saving = later<void>();
    const { page, visit, calls, name, nameIn } = await openBuilder(
      async (call) => {
        await saving.promise;
        return (stored = saved(call));
      },
      () => stored,
    );
    await type(name(), 'Typed just before leaving');
    await page.unmount();
    expect(names(calls)).toEqual(['Typed just before leaving']);

    const back = await visit();
    await pass(50);
    expect(nameIn(back)).toBeFalsy();
    await act(async () => saving.arrive());
    await pass(0);
    expect(nameIn(back)?.value).toBe('Typed just before leaving');
    await back.unmount();
  });
});

describe('the form builder’s autosave', () => {
  it('sends one save for a burst of typing', async () => {
    const { page, calls, name } = await openBuilder(saved);
    for (const text of ['F', 'Fo', 'Foo', 'Foot']) await type(name(), text);
    expect(page.text()).toContain('Unsaved changes');
    expect(asksBeforeUnload()).toBe(true);
    await pass(1300);
    expect(names(calls)).toEqual(['Foot']);
    await pass(5000);
    expect(page.text()).toContain('All changes saved');
    expect(patches(calls)).toHaveLength(1);
    expect(asksBeforeUnload()).toBe(false);
    await page.unmount();
  });

  it('waits before it tries a failed save again', async () => {
    let failing = true;
    const { page, calls, name } = await openBuilder((call) =>
      failing ? new Refusal(500, 'internal', 'The database is busy.') : saved(call),
    );
    await type(name(), 'Header form');
    await pass(1300);
    expect(page.text()).toContain('Not saved');
    expect(page.text()).toContain('The database is busy.');
    await pass(1000);
    expect(patches(calls)).toHaveLength(1);
    failing = false;
    await pass(1500);
    expect(names(calls)).toEqual(['Header form', 'Header form']);
    expect(page.text()).toContain('All changes saved');
    expect(page.text()).not.toContain('The database is busy.');
    await page.unmount();
  });

  it('never sends an invalid draft, says so, and asks before leaving loses it', async () => {
    const { page, calls, name } = await openBuilder(saved);
    await type(name(), ' ');
    await pass(3000);
    expect(patches(calls)).toHaveLength(0);
    expect(page.text()).toContain('Not saved: fix the highlighted settings');
    expect(asksBeforeUnload()).toBe(true);
    await page.goTo('/forms');
    await pass(10);
    expect(page.at()).toBe('/here');
    await click(page.button('Stay on this page'));
    await type(name(), 'Named again');
    await pass(1300);
    expect(names(calls)).toEqual(['Named again']);
    await page.unmount();
  });

  it('saves what is left when the person leaves, without asking', async () => {
    const { page, calls, name } = await openBuilder(saved);
    await type(name(), 'Left early');
    await page.goTo('/forms');
    await pass(10);
    expect(page.at()).toBe('/forms');
    expect(names(calls)).toEqual(['Left early']);
    await page.unmount();
  });

  it('restores a version only once the pending edits are stored', async () => {
    let failing = true;
    const { page, calls, name } = await openBuilder((call) =>
      failing ? new Refusal(500, 'internal', 'The database is busy.') : saved(call),
    );
    await type(name(), 'Edited');
    await click(page.button('Version history'));
    await pass(10);
    await click(page.button('Restore to draft: version 1'));
    await pass(10);
    expect(page.text()).toContain('Not restored');
    expect(calls.some((call) => call.path.endsWith('/restore'))).toBe(false);
    failing = false;
    await click(page.button('Restore to draft: version 1'));
    await pass(10);
    expect(calls.filter((call) => call.path.endsWith('/restore'))).toHaveLength(1);
    await page.unmount();
  });

  it('stops saving a form that was deleted', async () => {
    const answer = later<unknown>();
    const { page, calls, name } = await openBuilder(() => answer.promise);
    await type(name(), 'Going');
    await click(page.button('Delete form'));
    const confirm = page.buttons().filter((b) => b.textContent === 'Delete form')[1]!;
    await click(confirm);
    await pass(10);
    expect(page.at()).toBe('/forms');
    await pass(60_000);
    expect(patches(calls)).toHaveLength(0);
    await page.unmount();
  });
});

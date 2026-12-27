// The website page, About and automation editors open from a copy read for this visit, never from
// an older one still in memory, and wait for a save of their own that is still on its way. The post
// editor and the form builder have the same in editor-opens-fresh and form-builder.
import '../testing/dom';
import type { DispatchDocument, Flow, SitePage, SiteSettings } from '@swarm/domain';
import type { QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flowQuery } from '../api/flows';
import { keys } from '../api/queries';
import { sitePageQuery, siteSettingsQuery } from '../api/site';
import { CH, CHANNEL, Refusal, fakeApi, hex, later, openPage, testClient } from '../testing/app';
import { click, settle, until } from '../testing/mount';
import { FlowBuilderPage } from './FlowBuilder';
import { SiteAboutEditor, SitePageEditor } from './SitePages';

/** The rich text editor, reduced to what it was opened with and one way to change it. */
const editor = vi.hoisted(() => ({
  opened: [] as string[],
  text: '',
  onUpdate: (() => {}) as (event: { transaction: { docChanged: boolean } }) => void,
}));
vi.mock('@tiptap/react', async (original) => {
  const { useState } = await import('react');
  return {
    ...(await original<object>()),
    EditorContent: () => null,
    useEditorState: () => null,
    useEditor: (options: { content: { content: { text: string }[] }; onUpdate: never }) => {
      useState(() => editor.opened.push(options.content.content[0]?.text ?? ''));
      editor.onUpdate = options.onUpdate;
      return {
        isDestroyed: true,
        setEditable: () => {},
        getJSON: () => ({ type: 'doc', content: [{ type: 'text', text: editor.text }] }),
      };
    },
  };
});
vi.mock('./Editor', () => ({
  Toolbar: () => null,
  SnippetTools: ({ children }: { children: unknown }) => children,
}));
const doc = (text: string) =>
  ({ type: 'doc', content: [{ type: 'text', text }] }) as unknown as DispatchDocument;
vi.mock('./SiteStudio', () => ({
  useSiteStudio: () => ({
    channel: CHANNEL,
    // The layout's copy, from when the website section was opened.
    settings: { url: 'https://daily.example.com', about: doc('About, as it was') },
    canEdit: true,
    canAdmin: true,
  }),
}));
vi.mock('../flows/Canvas', () => ({ FlowCanvas: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
  editor.opened.length = 0;
});

const PAGE = `pg_${hex(5)}`;
const FLOW = `fl_${hex(6)}`;
const sitePage = (text: string) =>
  ({
    id: PAGE,
    channelId: CH,
    title: text,
    slug: 'contact',
    status: 'published',
    inNav: true,
    landingFormId: null,
    url: 'https://daily.example.com/contact',
    content: doc(text),
  }) as unknown as SitePage;
const settings = (text: string) =>
  ({ url: 'https://daily.example.com', about: doc(text) }) as unknown as SiteSettings;

/** Opens `page` with `cached` in memory. Every read and every save gets its answer from the test. */
async function open(
  page: ReactNode,
  path: string,
  remember: (client: QueryClient) => void,
  answers: { read: () => unknown; save?: (body: unknown) => unknown },
) {
  fakeApi((call) => {
    if (call.path === path)
      return call.method === 'GET' ? answers.read() : answers.save!(call.body);
    if (call.path.endsWith('/flags')) return { flags: {} };
    if (call.path.endsWith('/milestones')) return { items: [] };
    return [];
  });
  const client = testClient();
  client.setQueryData(keys.channel(CH), CHANNEL);
  remember(client);
  const visit = () => openPage(page, { client });
  return { visit, page: await visit() };
}

const write = (text: string) =>
  act(async () => {
    editor.text = text;
    editor.onUpdate({ transaction: { docChanged: true } });
  });
const textIn = (body: unknown, key: 'content' | 'about') =>
  (body as Record<string, { content: { text: string }[] }>)[key]!.content[0]!.text;
const openedWith = (text: string) => until(() => expect(editor.opened).toEqual([text]));

describe('a website page', () => {
  const openSitePage = (answers: Parameters<typeof open>[3]) =>
    open(
      <SitePageEditor pageId={PAGE} />,
      `/api/v1/channels/${CH}/site/pages/${PAGE}`,
      (client) => client.setQueryData(sitePageQuery(CH, PAGE).queryKey, sitePage('As it was')),
      answers,
    );

  it('shows the newer text, not the copy in memory', async () => {
    const answer = later<SitePage>();
    const { page } = await openSitePage({ read: () => answer.promise });
    await settle(20);
    expect(editor.opened).toEqual([]);
    answer.arrive(sitePage('Changed by a colleague'));
    await openedWith('Changed by a colleague');
    await page.unmount();
  });

  it('says so when it can’t be read, instead of opening the old copy', async () => {
    let down = true;
    const { page } = await openSitePage({
      read: () =>
        down ? new Refusal(503, 'unavailable', 'Swarm is not available.') : sitePage('At last'),
    });
    await until(() => page.button('Try again'));
    expect(page.text()).toContain('Page not available');
    expect(editor.opened).toEqual([]);
    down = false;
    await click(page.button('Try again'));
    await openedWith('At last');
    await page.unmount();
  });

  it('waits for a save that was still on its way when the person left', async () => {
    let stored = sitePage('First');
    const saving = later<void>();
    const { page, visit } = await openSitePage({
      read: () => stored,
      save: async (body) => {
        await saving.promise;
        return (stored = sitePage(textIn(body, 'content')));
      },
    });
    await openedWith('First');
    await write('Saved just before leaving');
    await click(page.button('Save changes'));
    await page.unmount();
    editor.opened.length = 0;

    const back = await visit();
    await settle(20);
    expect(editor.opened).toEqual([]);
    saving.arrive();
    await openedWith('Saved just before leaving');
    await back.unmount();
  });
});

describe('the About page', () => {
  it('shows the newer text, not the one the website section was opened with', async () => {
    const { page } = await open(
      <SiteAboutEditor />,
      `/api/v1/channels/${CH}/site/settings`,
      (client) => client.setQueryData(siteSettingsQuery(CH).queryKey, settings('About, as it was')),
      { read: () => settings('About, changed since') },
    );
    await openedWith('About, changed since');
    await page.unmount();
  });
});

describe('an automation', () => {
  const flow = (longer: boolean) =>
    ({
      id: FLOW,
      channelId: CH,
      name: 'Welcome',
      status: 'draft',
      liveVersion: null,
      draftGraph: {
        nodes: [
          { id: 'trigger', type: 'trigger', config: { event: 'confirmed' } },
          ...(longer ? [{ id: 'end', type: 'exit', config: {} }] : []),
        ],
        edges: longer ? [{ from: 'trigger', to: 'end' }] : [],
      },
      draftPending: null,
      issues: [],
      emails: [],
      runs: {},
    }) as unknown as Flow;
  const steps = (body: unknown) => (body as Flow).draftGraph.nodes.length;

  it('builds on the newer steps, not on the copy in memory', async () => {
    const sent: number[] = [];
    const answer = later<Flow>();
    const { page } = await open(
      <FlowBuilderPage flowId={FLOW} tab="build" />,
      `/api/v1/flows/${FLOW}`,
      (client) => client.setQueryData(flowQuery(FLOW).queryKey, flow(false)),
      {
        read: () => answer.promise,
        save: (body) => {
          sent.push(steps(body));
          return { ...flow(true), draftGraph: (body as Flow).draftGraph };
        },
      },
    );
    const add = () => page.buttons().find((b) => /^Add /.test(b.textContent));
    await settle(20);
    expect(add()).toBeUndefined();
    answer.arrive(flow(true));
    await until(() => expect(add()).toBeDefined());
    await click(add()!);
    await page.unmount();
    // Both steps of the newer copy. The one just added isn't finished, so it is stored apart.
    expect(sent).toEqual([2]);
  });
});

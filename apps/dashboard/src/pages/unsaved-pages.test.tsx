// The pages that hold unsaved work: which of them ask before they are left, and what a save counts
// as saved when the person kept typing while it ran.
import '../testing/dom';
import type { DispatchDocument, Flow, SitePage } from '@swarm/domain';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '../api/queries';
import { CurrentChannelProvider } from '../channel';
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
import { asksBeforeUnload, click, settle, type, until } from '../testing/mount';
import { NewCirclePage } from './CircleBuilder';
import { FlowBuilderPage } from './FlowBuilder';
import { SiteAboutEditor, SitePageEditor } from './SitePages';

/** The rich text editor, reduced to the one thing these pages take from it: a document. */
const editor = vi.hoisted(() => ({
  text: '',
  onUpdate: (() => {}) as (event: { transaction: { docChanged: boolean } }) => void,
}));
vi.mock('@tiptap/react', async (original) => ({
  ...(await original<object>()),
  EditorContent: () => null,
  useEditorState: () => null,
  useEditor: (options: { onUpdate: typeof editor.onUpdate }) => {
    editor.onUpdate = options.onUpdate;
    return {
      isDestroyed: true,
      setEditable: () => {},
      getJSON: () => ({ type: 'doc', content: [{ type: 'text', text: editor.text }] }),
    };
  },
}));
vi.mock('./Editor', () => ({
  Toolbar: () => null,
  SnippetTools: ({ children }: { children: unknown }) => children,
}));
vi.mock('./SiteStudio', () => ({
  useSiteStudio: () => ({
    channel: CHANNEL,
    settings: { url: 'https://daily.example.com', about: { type: 'doc', content: [] } },
    canEdit: true,
    canAdmin: true,
  }),
}));
vi.mock('../flows/Canvas', () => ({ FlowCanvas: () => null }));

afterEach(() => vi.unstubAllGlobals());

const write = (text: string) =>
  act(async () => {
    editor.text = text;
    editor.onUpdate({ transaction: { docChanged: true } });
  });
const textIn = (body: unknown) =>
  (body as { content: DispatchDocument }).content.content[0] as unknown as { text: string };
const asking = (page: Awaited<ReturnType<typeof openPage>>) =>
  page.container.all((el) => el.tagName === 'DIALOG' && el.open).length > 0;

describe('a website page', () => {
  const PAGE = `pg_${hex(5)}`;
  const stored = (patch: Partial<SitePage> = {}) =>
    ({
      id: PAGE,
      channelId: CH,
      title: 'Contact',
      slug: 'contact',
      status: 'published',
      inNav: true,
      landingFormId: null,
      url: 'https://daily.example.com/contact',
      content: { type: 'doc', content: [] },
      ...patch,
    }) as unknown as SitePage;

  async function openEditor(patch: (call: Call) => unknown) {
    const calls = fakeApi((call) => {
      if (call.method === 'PATCH') return patch(call);
      if (call.path.endsWith(`/pages/${PAGE}`)) return stored();
      if (call.path.endsWith('/flags')) return { flags: {} };
      if (call.path.endsWith('/milestones')) return { items: [] };
      return [];
    });
    const page = await openPage(<SitePageEditor pageId={PAGE} />);
    await until(() => page.button('Save changes'));
    const inputs = () => page.container.all((el) => el.tagName === 'INPUT');
    return { page, calls, title: () => inputs()[0]!, address: () => inputs()[1]! };
  }

  it('keeps what was typed during a save as unsaved, and sends it next time', async () => {
    const answers = [later<SitePage>(), later<SitePage>()];
    let n = 0;
    const { page, calls, address } = await openEditor(() => answers[n++]!.promise);
    await write('first');
    await click(page.button('Save changes'));
    await write('first and second');
    await type(address(), 'contact-us');
    answers[0]!.arrive(stored());
    await settle();

    expect(page.text()).toContain('Unsaved changes');
    expect(address().value).toBe('contact-us');
    expect(asksBeforeUnload()).toBe(true);

    await click(page.button('Save changes'));
    answers[1]!.arrive(stored({ slug: 'contact-us' }));
    await settle();
    const sent = calls.filter((call) => call.method === 'PATCH').map((call) => call.body);
    expect(sent.map((body) => textIn(body).text)).toEqual(['first', 'first and second']);
    expect(page.text()).toContain('Saved.');
    expect(asksBeforeUnload()).toBe(false);
    await page.unmount();
  });

  it('sends the text again after a save that failed', async () => {
    let failing = true;
    const { page, calls } = await openEditor(() =>
      failing ? new Refusal(500, 'internal', 'The database is busy.') : stored(),
    );
    await write('kept');
    await click(page.button('Save changes'));
    await settle();
    expect(page.text()).toContain('Unsaved changes');
    failing = false;
    await click(page.button('Save changes'));
    await settle();
    const sent = calls.filter((call) => call.method === 'PATCH').map((call) => call.body);
    expect(sent.map((body) => textIn(body).text)).toEqual(['kept', 'kept']);
    await page.unmount();
  });

  it('asks before it is left with unsaved text', async () => {
    const { page } = await openEditor(() => stored());
    await write('not saved');
    await page.goTo('/site');
    await settle();
    expect(asking(page)).toBe(true);
    await click(page.button('Stay on this page'));
    expect(page.at()).toBe('/here');
    await page.unmount();
  });

  it('counts the About page the same way', async () => {
    const settings = {
      url: 'https://daily.example.com',
      about: { type: 'doc', content: [] },
    };
    const answer = later<unknown>();
    fakeApi((call) => {
      if (call.path.endsWith('/settings'))
        return call.method === 'PATCH' ? answer.promise : settings;
      return [];
    });
    const page = await openPage(<SiteAboutEditor />);
    await until(() => page.button('Save About page'));
    await write('about');
    await click(page.button('Save About page'));
    await write('about us');
    answer.arrive(settings);
    await settle();
    expect(page.text()).not.toContain('Saved.');
    expect(page.button('Save About page').disabled).toBe(false);
    expect(asksBeforeUnload()).toBe(true);
    await page.unmount();
  });
});

describe('an automation', () => {
  const FLOW = `fl_${hex(6)}`;
  const flow = (patch: Partial<Flow> = {}) =>
    ({
      id: FLOW,
      channelId: CH,
      name: 'Welcome',
      status: 'draft',
      liveVersion: null,
      draftGraph: { nodes: [], edges: [] },
      draftPending: null,
      issues: [],
      emails: [],
      runs: {},
      ...patch,
    }) as unknown as Flow;
  const withTrigger = flow({
    draftGraph: {
      nodes: [{ id: 'trigger', type: 'trigger', config: { event: 'confirmed' } }],
      edges: [],
    } as unknown as Flow['draftGraph'],
  });

  async function openFlow(data: Flow, patch: (call: Call) => unknown) {
    const calls = fakeApi((call) => {
      if (call.method === 'PATCH') return patch(call);
      if (call.path === `/api/v1/flows/${FLOW}`) return data;
      if (call.path.endsWith('/flags')) return { flags: {} };
      if (call.path.endsWith('/milestones')) return { items: [] };
      return [];
    });
    const client = testClient();
    client.setQueryData(keys.channel(CH), CHANNEL);
    const page = await openPage(<FlowBuilderPage flowId={FLOW} tab="build" />, { client });
    const add = await until(() => {
      const step = page.buttons().find((b) => /^Add /.test(b.textContent));
      if (!step) throw new Error('The automation has not loaded.');
      return step;
    });
    return { page, calls, add: () => click(add) };
  }

  it('asks while its trigger is unfinished, since nothing can be saved', async () => {
    const { page, calls, add } = await openFlow(flow(), () => flow());
    await page.goTo('/here?tab=stats');
    await settle();
    expect(asking(page)).toBe(false);
    await add();
    expect(asksBeforeUnload()).toBe(true);
    await page.goTo('/flows');
    await settle();
    expect(asking(page)).toBe(true);
    await click(page.button('Stay on this page'));
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
    await page.unmount();
  });

  it('saves on the way out without asking when it can', async () => {
    const { page, calls, add } = await openFlow(withTrigger, () => withTrigger);
    await add();
    expect(asksBeforeUnload()).toBe(true);
    await page.goTo('/flows');
    await settle();
    expect(page.at()).toBe('/flows');
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    await page.unmount();
  });

  it('asks when the last save was refused', async () => {
    const { page, add } = await openFlow(
      withTrigger,
      () => new Refusal(400, 'validation_failed', 'A step is not right.'),
    );
    await add();
    await until(() => {
      if (!page.text().includes('Not saved')) throw new Error('still saving');
    });
    await page.goTo('/flows');
    await settle();
    expect(asking(page)).toBe(true);
    await click(page.button('Leave without saving'));
    await settle();
    expect(page.at()).toBe('/flows');
    await page.unmount();
  });
});

describe('a new segment', () => {
  async function openNew() {
    const calls = fakeApi((call) => {
      if (call.path.endsWith('/flags')) return { flags: {} };
      if (call.path.endsWith('/circles') && call.method === 'POST') {
        return { id: `ci_${hex(7)}`, name: 'Readers' };
      }
      if (call.path.includes('/preview')) return { count: 0, activeCount: 0, sample: [] };
      if (call.path.includes('/levels')) return { items: [] };
      return [];
    });
    const client = testClient();
    client.setQueryData(keys.channels(`ws_${hex(1)}`), [CHANNEL]);
    const page = await openPage(
      <CurrentChannelProvider>
        <NewCirclePage channelId={CH} />
      </CurrentChannelProvider>,
      { client },
    );
    await until(() => page.button('Create segment'));
    return { page, calls, name: () => page.container.all((el) => el.tagName === 'INPUT')[0]! };
  }

  it('is left without a question until something is filled in', async () => {
    const { page } = await openNew();
    expect(asksBeforeUnload()).toBe(false);
    await page.goTo('/circles');
    await settle();
    expect(page.at()).toBe('/circles');
    await page.unmount();
  });

  it('asks once it has a name', async () => {
    const { page, name } = await openNew();
    await type(name(), 'Readers');
    await page.goTo('/circles');
    await settle();
    expect(asking(page)).toBe(true);
    expect(page.at()).toBe('/here');
    await click(page.button('Leave without saving'));
    await settle();
    expect(page.at()).toBe('/circles');
    await page.unmount();
  });
});

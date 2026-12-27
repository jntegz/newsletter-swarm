// Leaving a page with unsaved work: the app asks first, once, and lets go when there is nothing
// left to lose.
import '../testing/dom';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { openPage } from '../testing/app';
import { asksBeforeUnload, click, settle } from '../testing/mount';
import { UnsavedBar } from './UnsavedBar';
import { askToLeave, useUnsavedGuard } from './unsaved';

const noop = () => {};
const QUESTION = 'Leave without saving?';

/** Two forms with something typed in them, as on Site Studio. */
function TwoForms() {
  const [first, setFirst] = useState(true);
  const [second, setSecond] = useState(true);
  const navigate = useNavigate();
  return (
    <>
      <h1>Two forms</h1>
      <UnsavedBar dirty={first} pending={false} onDiscard={noop} label="First" />
      <UnsavedBar dirty={second} pending={false} onDiscard={noop} label="Second" />
      <button onClick={() => setFirst(false)}>Save first</button>
      <button onClick={() => setSecond(false)}>Save second</button>
      <button
        onClick={() => {
          setFirst(false);
          setSecond(false);
          void navigate({ to: '/there' as never, ignoreBlocker: true });
        }}
      >
        Save and go
      </button>
    </>
  );
}

/** The question is drawn all the time, as a closed <dialog>. */
const asking = (page: Awaited<ReturnType<typeof openPage>>) =>
  page.container.all((el) => el.tagName === 'DIALOG' && el.open).length > 0;

describe('leaving with unsaved work', () => {
  it('asks once, and stays when the person says so', async () => {
    const page = await openPage(<TwoForms />);
    await page.goTo('/there');
    await settle();
    expect(asking(page)).toBe(true);
    expect(page.text()).toContain(QUESTION);
    expect(page.text()).toContain('aren’t saved');
    await click(page.button('Stay on this page'));
    expect(asking(page)).toBe(false);
    // The closed question says nothing about the page any more.
    expect(page.text()).not.toContain('aren’t saved');
    expect(page.at()).toBe('/here');
    expect(page.text()).toContain('Two forms');
    await page.unmount();
  });

  it('goes when the person says so, with no second question for the second form', async () => {
    const page = await openPage(<TwoForms />);
    await page.goTo('/there');
    await settle();
    await click(page.button('Leave without saving'));
    await settle();
    expect(asking(page)).toBe(false);
    expect(page.text()).toContain('Another page: /there');
    await page.unmount();
  });

  it('takes Escape as staying', async () => {
    const page = await openPage(<TwoForms />);
    await page.goTo('/there');
    await settle();
    page.container.querySelector('dialog')!.close();
    await settle();
    expect(page.at()).toBe('/here');
    expect(asking(page)).toBe(false);
    await page.unmount();
  });

  it('never asks once everything is saved, nor right after a save', async () => {
    const page = await openPage(<TwoForms />);
    await click(page.button('Save first'));
    await click(page.button('Save second'));
    await page.goTo('/there');
    await settle();
    expect(page.at()).toBe('/there');
    await page.unmount();

    const again = await openPage(<TwoForms />);
    await click(again.button('Save and go'));
    await settle();
    expect(asking(again)).toBe(false);
    expect(again.at()).toBe('/there');
    await again.unmount();
  });

  it('goes by itself when the save finishes while the question is up', async () => {
    const page = await openPage(<TwoForms />);
    await page.goTo('/there');
    await settle();
    await click(page.button('Save first'));
    expect(asking(page)).toBe(true);
    await click(page.button('Save second'));
    await settle();
    expect(page.at()).toBe('/there');
    await page.unmount();
  });

  it('does not ask for a link within the page', async () => {
    const page = await openPage(<TwoForms />);
    await page.goTo('/here#main');
    await settle();
    expect(asking(page)).toBe(false);
    await page.unmount();
  });

  it('asks an action that leaves by other means, and forgets a page that has gone', async () => {
    const page = await openPage(<TwoForms />);
    const leaving = askToLeave();
    await settle();
    await click(page.button('Stay on this page'));
    await expect(leaving).resolves.toBe(false);
    await page.unmount();
    await expect(askToLeave()).resolves.toBe(true);
  });
});

describe('work that is saved as its page closes', () => {
  function Studio() {
    useUnsavedGuard(true, { savedOnLeave: true });
    return <h1>Studio</h1>;
  }

  it('only has the browser ask, when the tab closes', async () => {
    const page = await openPage(<Studio />);
    expect(asksBeforeUnload()).toBe(true);
    await page.goTo('/there');
    await settle();
    expect(page.at()).toBe('/there');
    expect(asksBeforeUnload()).toBe(false);
    await page.unmount();
  });
});

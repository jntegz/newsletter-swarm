// What a test does with a component mounted in the small DOM of ./dom.ts: read what a person would
// see, click, type, wait. Import './dom' first in the test.
import { act, type ReactNode } from 'react';
import { FakeElement, FakeEvent, doc, win, type FakeNode } from './dom';

/** Lets promises and effects that are ready run, inside React's act. */
export const settle = (ms = 0) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

/** Waits until `check` stops throwing, for something several requests away. */
export async function until<T>(check: () => T, timeoutMs = 4000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      return check();
    } catch (error) {
      if (Date.now() > end) throw error;
      await settle(15);
    }
  }
}

/** Mounts a React tree and gives what a person could see of it and do to it. */
export async function mount(node: ReactNode) {
  const { createRoot } = await import('react-dom/client');
  const container = doc.body.appendChild(doc.createElement('div'));
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(node));
  return {
    container,
    text: () => container.textContent.replace(/\s+/g, ' ').trim(),
    rerender: (next: ReactNode) => act(async () => root.render(next)),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
    buttons: () => container.all((el) => el.tagName === 'BUTTON'),
    /** The button with this name (its aria-label or its text), or an error that lists them. */
    button: (name: string) => named(container, 'BUTTON', name),
    link: (name: string) => named(container, 'A', name),
  };
}

function named(container: FakeElement, tag: string, name: string): FakeElement {
  const nameOf = (el: FakeElement) =>
    (el.getAttribute('aria-label') ?? el.textContent).replace(/\s+/g, ' ').trim();
  const all = container.all((el) => el.tagName === tag);
  const found = all.find((el) => nameOf(el) === name);
  if (!found) throw new Error(`No ${tag} "${name}". There is: ${all.map(nameOf).join(' | ')}`);
  return found;
}

/** A click, and what the browser does with one on a form's submit button. */
export const click = (el: FakeElement) =>
  act(async () => {
    if (el.disabled || !el.dispatchEvent(new FakeEvent('click')) || el.type !== 'submit') return;
    let form: FakeNode | null = doc.getElementById(el.getAttribute('form') ?? '');
    for (form ??= el.parentNode; form && form.nodeName !== 'FORM';) form = form.parentNode;
    form?.dispatchEvent(new FakeEvent('submit'));
  });

/** Replaces a field's value, as typing it would. */
export const type = (el: FakeElement, value: string) =>
  act(async () => {
    // Through the class, so React's own watch on this element sees a value it didn't set.
    Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new FakeEvent('input'));
    if (el.tagName === 'SELECT') el.dispatchEvent(new FakeEvent('change'));
  });

/** Whether the browser would ask before closing or reloading the tab now. */
export function asksBeforeUnload(): boolean {
  const event = new FakeEvent('beforeunload');
  win.dispatchEvent(event);
  return event.defaultPrevented;
}

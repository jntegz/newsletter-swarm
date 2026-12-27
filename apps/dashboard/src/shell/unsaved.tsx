// Work on screen that isn't stored yet, and the question asked before it is lost. A page says it
// has some with useUnsavedGuard. The browser then asks before the tab closes or reloads, and
// LeaveGuard (one for the whole shell, so two bars on a page still ask once) asks before the app
// shows another page. An action that leaves the page by other means than a link, such as signing
// out, calls askToLeave() first.
import { Button, Dialog } from '@swarm/ui/components';
import { useBlocker } from '@tanstack/react-router';
import { useEffect, useSyncExternalStore } from 'react';

interface Unsaved {
  /** Something on the page would be lost by leaving it. */
  any: boolean;
  /** The question is on screen. */
  asking: boolean;
}

/** One entry for each guard that has something to lose. */
const held = new Set<symbol>();
const listeners = new Set<() => void>();
let question: { promise: Promise<boolean>; answer: (leave: boolean) => void } | null = null;
let current: Unsaved = { any: false, asking: false };

function publish() {
  current = { any: held.size > 0, asking: question !== null };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const read = () => current;

/** Takes the person's answer, or theirs by default once there is nothing left to lose. */
function answer(leave: boolean) {
  const asked = question;
  if (!asked) return;
  question = null;
  publish();
  asked.answer(leave);
}

/** Whether to go on. Asks first when something on the page would be lost. */
export function askToLeave(): Promise<boolean> {
  if (!held.size) return Promise.resolve(true);
  if (!question) {
    let resolve: (leave: boolean) => void = () => undefined;
    const promise = new Promise<boolean>((done) => (resolve = done));
    question = { promise, answer: resolve };
    publish();
  }
  return question.promise;
}

/**
 * Asks before `dirty` work is lost: by the browser when the tab closes or reloads, and by
 * LeaveGuard when the app goes to another page. `savedOnLeave` is for a page that stores its
 * work as it closes: going to another page loses nothing there, but closing the tab can.
 */
export function useUnsavedGuard(dirty: boolean, { savedOnLeave = false } = {}) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older browsers need returnValue set to show the prompt.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  useEffect(() => {
    if (!dirty || savedOnLeave) return;
    const entry = Symbol('unsaved');
    held.add(entry);
    publish();
    return () => {
      held.delete(entry);
      publish();
      // Saved while the question was up (Save, then a link straight after): nothing is lost now.
      if (!held.size) answer(true);
    };
  }, [dirty, savedOnLeave]);
}

interface Place {
  pathname: string;
  search: unknown;
}

/** The router's question. A link within the page (Skip to content) goes nowhere and never asks. */
async function blocksLeaving({ current: from, next: to }: { current: Place; next: Place }) {
  if (from.pathname === to.pathname && JSON.stringify(from.search) === JSON.stringify(to.search)) {
    return false;
  }
  return !(await askToLeave());
}

/** Rendered once, in the shell. */
export function LeaveGuard() {
  const { any, asking } = useSyncExternalStore(subscribe, read, read);
  // useUnsavedGuard has its own beforeunload, which also covers what `savedOnLeave` leaves out.
  useBlocker({ shouldBlockFn: blocksLeaving, disabled: !any, enableBeforeUnload: false });
  return (
    <Dialog
      open={asking}
      onClose={() => answer(false)}
      title="Leave without saving?"
      // Only while it asks: the closed dialog stays in the page, which it would say is not saved.
      description={
        asking ? 'The changes on this page aren’t saved. If you leave now, they are lost.' : null
      }
      actions={
        <>
          <Button variant="ghost" onClick={() => answer(false)}>
            Stay on this page
          </Button>
          <Button variant="danger" onClick={() => answer(true)}>
            Leave without saving
          </Button>
        </>
      }
    />
  );
}

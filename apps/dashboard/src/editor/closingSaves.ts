/**
 * Editors that have closed with a save still on its way, by the id of what they edit. Going back to
 * it within that moment has to wait for the save (FreshCopy does), or the editor would open the
 * text from before it, and the next save would put that text back over the newer one.
 */
interface ClosingQueue {
  close: (onSettled: () => void) => void;
}

const closing = new Map<string, Promise<void>>();

/** Closes an editor's save queue. `onSettled` runs once everything is stored, or given up. */
export function closeSaves(id: string, saves: ClosingQueue, onSettled: () => void) {
  let done: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => (done = resolve));
  closing.set(id, settled);
  saves.close(() => {
    if (closing.get(id) === settled) closing.delete(id);
    done();
    onSettled();
  });
}

/** The same for an editor that saves when asked: call it with each save as it starts. */
export function underway<T>(id: string, save: Promise<T>): Promise<T> {
  const settled = Promise.allSettled([closing.get(id), save]).then(() => {
    if (closing.get(id) === settled) closing.delete(id);
  });
  closing.set(id, settled);
  return save;
}

/** Resolves once no closed editor of this is still saving. */
export async function savesClosed(id: string): Promise<void> {
  for (let settled = closing.get(id); settled; settled = closing.get(id)) await settled;
}

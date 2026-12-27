/**
 * Post editors that have closed with a save still on its way. Going back to the post within that
 * moment has to wait for the save, or the editor would open the text from before it, and the next
 * save would put that text back over the newer one.
 */
interface ClosingQueue {
  close: (onSettled: () => void) => void;
}

const closing = new Map<string, Promise<void>>();

/** Closes an editor's save queue. `onSettled` runs once everything is stored, or given up. */
export function closeSaves(postId: string, saves: ClosingQueue, onSettled: () => void) {
  let done: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => (done = resolve));
  closing.set(postId, settled);
  saves.close(() => {
    if (closing.get(postId) === settled) closing.delete(postId);
    done();
    onSettled();
  });
}

/** Resolves once no closed editor of this post is still saving. */
export async function savesClosed(postId: string): Promise<void> {
  for (let settled = closing.get(postId); settled; settled = closing.get(postId)) await settled;
}

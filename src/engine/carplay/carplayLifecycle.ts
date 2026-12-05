/**
 * Reference-counted attach/detach for a resource that several app mounts share.
 *
 * A CarPlay cold launch mounts a headless app tree; when the phone UI opens, its own tree
 * mounts and the headless one unmounts, in either order. The resource stays attached until
 * the last mount releases it.
 */
export function createRefCountedLifecycle(
  attach: () => void,
  detach: () => void
): () => () => void {
  let users = 0;
  return () => {
    users += 1;
    if (users === 1) attach();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      users -= 1;
      if (users === 0) detach();
    };
  };
}

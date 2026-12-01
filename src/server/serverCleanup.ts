export function createServerCleanup(steps: Array<() => void | Promise<unknown>>): () => Promise<void> {
  let cleanupPromise: Promise<void> | null = null;
  return () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      for (const step of steps) {
        try {
          await step();
        } catch {
          // Continue releasing the remaining server resources.
        }
      }
    })();
    return cleanupPromise;
  };
}

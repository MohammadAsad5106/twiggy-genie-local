/**
 * Memoise a one-shot schema initialiser. The first caller runs `work`; concurrent
 * and later callers await the same promise. A rejected run is forgotten so the
 * next call retries, which keeps a transient database outage recoverable.
 */
export function lazyInit(work: () => Promise<void>): () => Promise<void> {
  let ready: Promise<void> | null = null;
  return () => {
    if (!ready) {
      ready = work().catch(error => {
        ready = null;
        throw error;
      });
    }
    return ready;
  };
}

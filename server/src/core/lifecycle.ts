/**
 * Work that outlives the request that started it (webhook deliveries, automations, backups), so a
 * stopping server can wait for it instead of cutting it off.
 */
const tasks = new Set<Promise<unknown>>();
let stopping = false;

/** True once the server was asked to stop: timers start nothing new. */
export const isStopping = () => stopping;
export const beginStop = () => void (stopping = true);
export const pendingWork = () => tasks.size;

export function track<T>(work: Promise<T>): Promise<T> {
  tasks.add(work);
  const done = () => void tasks.delete(work);
  work.then(done, done);
  return work;
}

/** Resolves when nothing is left, including work started by the work being waited for. */
export async function drain() {
  while (tasks.size) await Promise.allSettled([...tasks]);
}

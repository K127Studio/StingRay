/**
 * Work that outlives the request that started it (webhook deliveries, automations, backups), so a
 * stopping server can wait for it instead of cutting it off.
 */
const tasks = new Set<Promise<unknown>>();
let stopping = false;
let paused = false;

/** True once the server was asked to stop: timers start nothing new. */
export const isStopping = () => stopping;
/** True also while the database is being changed: nothing new that writes. */
export const isResting = () => stopping || paused;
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

/* Requests that write, so that a change of database can wait for them and hold back the next ones. */
let writing = 0;
let quiet: (() => void) | null = null;
export const isPaused = () => paused;
/** Counts a request that writes; call what it gives back at the end. */
export function beginWrite() {
  writing++;
  return () => {
    if (--writing === 0) quiet?.();
  };
}
/** Resolves when no request is writing any more. */
export async function pause() {
  paused = true;
  if (!writing) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([new Promise<void>((done) => (quiet = done)), new Promise((_, no) => (timer = setTimeout(() => no(new Error("Some requests are still writing: try again later")), 60_000)))]);
  } finally {
    clearTimeout(timer);
    quiet = null;
  }
}
export const resume = () => void (paused = false);

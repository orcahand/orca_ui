// One request at a time for a poll: the timer's tick is skipped while the last request is still
// pending, so a slow backend never gets a stack of them (the browser has a few connections per
// host, the camera stream holds one, and E-STOP must never wait behind the rest); a refresh asked
// for while one is pending runs once that one has ended, so it never answers with a reading from
// before it was asked. No React: scripts/rig-hands.test.mjs runs it under plain node.

export interface Poller {
  /** The timer's: skipped while a request is pending. */
  tick(): void;
  /** Asked for (after a start, a stop): now, or as soon as the pending request ends. */
  refresh(): void;
  pending(): boolean;
}

export function oneAtATime<T>(
  fetch: () => Promise<T>,
  onOk: (value: T) => void,
  onError: (error: unknown) => void,
): Poller {
  let pending = false;
  let again = false;
  const run = () => {
    pending = true;
    let call: Promise<T>;
    try {
      call = fetch();
    } catch (e) {
      call = Promise.reject(e);
    }
    call
      .then(onOk, onError)
      .catch(() => undefined) // a callback that throws must not leave the poll pending
      .finally(() => {
        pending = false;
        if (again) {
          again = false;
          run();
        }
      });
  };
  return {
    tick: () => {
      if (!pending) run();
    },
    refresh: () => {
      if (pending) again = true;
      else run();
    },
    pending: () => pending,
  };
}

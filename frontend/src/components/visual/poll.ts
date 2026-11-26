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

/** A read shared by whoever asks (the boards' probe): a load asked for while one is in flight
 * gets one more read after it, shared by everyone who asked meanwhile, so it never answers with
 * what was read before it was asked; and only the latest answer is written: one overtaken by a
 * value set meanwhile (`overtake`, a board picked) is dropped, not written over it. */
export interface SharedRead<T> {
  load(): Promise<T>;
  /** A fresher value was just set: the read in flight must not write over it. */
  overtake(): void;
}

export function sharedRead<T>(fetch: () => Promise<T>, write: (value: T) => void): SharedRead<T> {
  let current: Promise<T> | null = null; // in flight
  let next: Promise<T> | null = null; // asked for meanwhile: starts once `current` ends
  let epoch = 0;
  const start = (): Promise<T> => {
    const mine = ++epoch;
    let call: Promise<T>;
    try {
      call = fetch();
    } catch (e) {
      call = Promise.reject(e);
    }
    call = call.then((value) => {
      if (mine === epoch) write(value);
      return value;
    });
    current = call;
    const clear = () => {
      if (current === call) current = null;
    };
    call.then(clear, clear);
    return call;
  };
  return {
    load: () => {
      if (!current) return start();
      next ??= current
        .catch(() => undefined)
        .then(() => {
          next = null;
          return start();
        });
      return next;
    },
    overtake: () => {
      epoch++;
    },
  };
}

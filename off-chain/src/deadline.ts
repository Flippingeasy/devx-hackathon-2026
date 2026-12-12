// Deadlines for chain providers. Mesh's providers set no timeout on their HTTP
// requests, so a request that a node or an indexer never answers is awaited
// for ever, and whatever waits on it hangs with nothing to say where.
// `withDeadlines` gives every call of a provider a deadline, and asks again
// for a read that was not answered.

/** A request that was not answered in time. */
export class Unanswered extends Error {
  constructor(what: string, ms: number) {
    super(`${what} was not answered within ${ms / 1000}s`);
    this.name = "Unanswered";
  }
}

/** `promise`, or an `Unanswered` error naming `what` once `ms` have passed. */
export function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  // Once the deadline has passed nobody waits for the answer, so a failure
  // that arrives later must not count as an unhandled one.
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Unanswered(what, ms)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export type DeadlineOptions = {
  /** How long each call may take, in milliseconds. Default 30,000. */
  ms?: number;
  /** How many times a read is asked in all before giving up. Default 3. */
  readTries?: number;
};

/**
 * `provider`, with a deadline on every call that returns a promise. A read
 * (`fetch…` or `get`) that is not answered is asked again; anything else is
 * asked once, because a submit that was not answered may still have gone
 * through. Errors the provider itself reports pass through unchanged, as do
 * plain properties and calls that return no promise.
 */
export function withDeadlines<T extends object>(provider: T, options: DeadlineOptions = {}): T {
  const ms = options.ms ?? 30_000;
  const readTries = options.readTries ?? 3;
  return new Proxy(provider, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const name = String(property);
      const tries = name.startsWith("fetch") || name === "get" ? readTries : 1;
      return (...args: unknown[]) => {
        const call = (): unknown => value.apply(target, args);
        const first = call();
        if (!(first instanceof Promise)) return first;
        return (async () => {
          let pending: Promise<unknown> = first;
          for (let attempt = 1; ; attempt++) {
            try {
              return await within(pending, ms, name);
            } catch (err) {
              if (!(err instanceof Unanswered) || attempt >= tries) throw err;
              pending = call() as Promise<unknown>;
            }
          }
        })();
      };
    },
  });
}

// Waiting out a provider's rate limit. Public Koios allows about 5,000
// requests a day from one address and answers 429 beyond that. When a
// provider answers 429, its requests stop for a while: two minutes, doubled
// after each further 429, up to an hour, or longer when the provider says so
// (Retry-After). Calls made meanwhile fail at once, without reaching the
// network, and the first request that succeeds afterwards ends the pause.

import type { ProviderKind } from "./config";
import { formatClock } from "./format";

export const FIRST_PAUSE_MS = 2 * 60_000;
export const LONGEST_PAUSE_MS = 60 * 60_000;

/** A provider's rate limit: no request goes to it before `until` (POSIX ms). */
export type RateLimit = { kind: ProviderKind; until: number };

/** What a provider call gives instead of an answer while the provider's rate limit holds. */
export class RateLimitError extends Error {
  readonly limit: RateLimit;

  constructor(limit: RateLimit, providerName: string) {
    super(`${providerName} rate limit reached: the app waits until ${formatClock(limit.until)} before asking again.`);
    this.name = "RateLimitError";
    this.limit = limit;
  }
}

type HttpErrorJson = { status?: unknown; headers?: Record<string, unknown> };

/** A provider's error as JSON, the way Mesh's providers throw it: `{ data, headers, status }`. */
function asJson(error: unknown): HttpErrorJson | null {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : null;
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as HttpErrorJson) : null;
  } catch {
    return null;
  }
}

/** Whether a provider's error is an HTTP 429 (too many requests). */
export function isRateLimited(error: unknown): boolean {
  if (error instanceof RateLimitError) return true;
  const object = error as { status?: unknown; response?: { status?: unknown } } | null;
  if (typeof object === "object" && object !== null) {
    if (object.status === 429 || object.response?.status === 429) return true;
  }
  const json = asJson(error);
  if (typeof json?.status === "number") return json.status === 429;
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return /\b429\b|too many requests|exceeded tier limit/i.test(text);
}

/** How long the provider asks the app to wait, from a Retry-After header, if it sent one. */
function retryAfterMs(error: unknown, now: number): number | null {
  const header = asJson(error)?.headers?.["retry-after"];
  if (typeof header !== "string" && typeof header !== "number") return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(String(header));
  return Number.isFinite(date) ? Math.max(date - now, 0) : null;
}

/** `after`: how many requests had been sent when the pause began. */
type Pause = { after: number; until: number; strikes: number };

type Guard = { kind: ProviderKind; pause: Pause | null; listeners: Set<() => void> };

const guards = new WeakMap<object, Guard>();

/** Methods that ask the provider over the network. */
const NETWORK_CALL = /^(fetch|submit|evaluate|get$|post$)/;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === "function";
}

/**
 * The provider, with its rate limit respected. Give this object, not the
 * provider itself, to everything that reads the chain or submits.
 */
export function guardProvider<T extends object>(provider: T, kind: ProviderKind, providerName: string): T {
  const guard: Guard = { kind, pause: null, listeners: new Set() };
  const notify = () => guard.listeners.forEach((listener) => listener());
  let sent = 0;

  const failed = (error: unknown): unknown => {
    if (!isRateLimited(error)) return error;
    const now = Date.now();
    const current = guard.pause;
    // Several requests in flight can meet the same limit: count it once.
    if (current && now < current.until) return new RateLimitError({ kind, until: current.until }, providerName);
    const strikes = (current?.strikes ?? 0) + 1;
    const backoff = Math.min(FIRST_PAUSE_MS * 2 ** (strikes - 1), LONGEST_PAUSE_MS);
    const until = now + Math.max(backoff, retryAfterMs(error, now) ?? 0);
    guard.pause = { after: sent, until, strikes };
    notify();
    return new RateLimitError({ kind, until }, providerName);
  };

  const wrappers = new Map<PropertyKey, { original: unknown; wrapper: unknown }>();
  const proxy = new Proxy(provider, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      // Only the methods that reach the network are wrapped; anything else,
      // such as the provider's HTTP client, which is callable, is left as it is.
      if (typeof value !== "function" || typeof property !== "string" || !NETWORK_CALL.test(property)) return value;
      const known = wrappers.get(property);
      if (known?.original === value) return known.wrapper;
      const wrapper = (...args: unknown[]) => {
        const pause = guard.pause;
        if (pause && Date.now() < pause.until) {
          return Promise.reject(new RateLimitError({ kind, until: pause.until }, providerName));
        }
        const request = ++sent;
        const result: unknown = value.apply(target, args);
        if (!isThenable(result)) return result;
        return Promise.resolve(result).then(
          (answer) => {
            // Only an answer to a request sent after the pause began shows the limit has lifted.
            if (guard.pause && request > guard.pause.after) {
              guard.pause = null;
              notify();
            }
            return answer;
          },
          (error: unknown) => {
            throw failed(error);
          },
        );
      };
      wrappers.set(property, { original: value, wrapper });
      return wrapper;
    },
  });
  guards.set(proxy, guard);
  return proxy;
}

/** The guarded provider's rate limit, from its first 429 until a request to it succeeds again. */
export function rateLimitOf(provider: object): RateLimit | null {
  const guard = guards.get(provider);
  return guard?.pause ? { kind: guard.kind, until: guard.pause.until } : null;
}

/** Hear when the guarded provider's rate limit starts, grows or ends. Returns the way to stop. */
export function onRateLimitChange(provider: object, listener: () => void): () => void {
  const guard = guards.get(provider);
  if (!guard) return () => undefined;
  guard.listeners.add(listener);
  return () => {
    guard.listeners.delete(listener);
  };
}

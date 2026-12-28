/** Statuses whose responses may not carry a body, which the Response constructor enforces. */
const BODILESS_STATUSES = new Set([204, 205, 304]);

/**
 * Wraps `fetch` so that a call always settles: it returns once the whole body has arrived, or rejects after
 * `deadlineMs`. The deadline is raced rather than left to an abort signal alone, because a fetch can stay
 * pending after its connection is gone, and the usage services share one running refresh among all requests.
 */
export function createFetchWithDeadline(fetch: typeof globalThis.fetch, deadlineMs: number): typeof globalThis.fetch {
  return async (input, init) => {
    const controller = new AbortController();
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    const readWhole = async (): Promise<Response> => {
      const response = await fetch(input, { ...init, signal });
      const body = await response.arrayBuffer();
      return new Response(BODILESS_STATUSES.has(response.status) ? null : body, {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`No complete answer within ${deadlineMs / 1000} s`));
        controller.abort();
      }, deadlineMs);
    });
    try {
      return await Promise.race([readWhole(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

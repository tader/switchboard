import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError } from './http.ts';
import { requestOrigin } from './request-origin.ts';

export const streamingPolicy = new AsyncLocalStorage<boolean>();
export const canStream = () => streamingPolicy.getStore() !== false && requestOrigin.getStore()?.mode !== 'instant';
export const unsupportedTransport = { error: 'Live event streams require Stable Link or local access', code: 'unsupported_transport', transport: 'sse' } as const;

/** Call only after normal user, ownership and connection-scope checks. */
export function requireStreamingTransport() {
  if (!canStream()) {
    throw Object.assign(new HttpError(409, 'Live event streams require Stable Link or local access'), {
      code: 'unsupported_transport', transport: 'sse',
    });
  }
}
export async function checkResponseTransport(response: Response) {
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream'
      && !canStream()) {
    await response.body?.cancel().catch(() => {});
    requireStreamingTransport();
  }
}

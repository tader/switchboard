import { HttpError } from './http.ts';
import { requestOrigin } from './request-origin.ts';

/** Call only after normal user, ownership and connection-scope checks. */
export function requireStreamingTransport() {
  if (requestOrigin.getStore()?.mode === 'instant') {
    throw Object.assign(new HttpError(409, 'Live event streams require Stable Link or local access'), {
      code: 'unsupported_transport', transport: 'sse',
    });
  }
}
export async function checkResponseTransport(response: Response) {
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream'
      && requestOrigin.getStore()?.mode === 'instant') {
    await response.body?.cancel().catch(() => {});
    requireStreamingTransport();
  }
}

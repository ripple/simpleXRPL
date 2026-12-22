import { SimpleXRPLError } from '../../../errors.js'
import { sleep } from '../../poll-schedule.js'

import type { HttpResponse } from './http-port.js'

/**
 * How long to wait before each further attempt of a read the gateway did not
 * answer. A gateway that restarts, or drops a connection it kept open, is
 * back within seconds; past these waits the failure is reported.
 */
// eslint-disable-next-line @typescript-eslint/no-magic-numbers -- A schedule reads best as its waits.
export const READ_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000]

const HTTP_BAD_GATEWAY = 502
const HTTP_SERVICE_UNAVAILABLE = 503
const HTTP_GATEWAY_TIMEOUT = 504

/** The statuses a gateway answers with while what is behind it is away. */
const GATEWAY_UNAVAILABLE: ReadonlySet<number> = new Set([
  HTTP_BAD_GATEWAY,
  HTTP_SERVICE_UNAVAILABLE,
  HTTP_GATEWAY_TIMEOUT,
])

/**
 * Whether a failed send never reached Custody: the connection was refused,
 * reset or closed. The SDK's own errors are answers of a kind (a timeout, a
 * refused token), and are not retried here.
 *
 * @param error - What the send threw.
 * @returns `true` for a failed connection.
 */
function isConnectionFailure(error: unknown): boolean {
  return !(error instanceof SimpleXRPLError)
}

/**
 * Send a read, and send it again when the gateway could not be reached or
 * answered that it is unavailable.
 *
 * Only reads go through this: a read changes nothing, so asking twice is
 * safe. It matters most while the SDK waits on an intent or a transaction it
 * has already proposed, where one dropped connection would otherwise lose
 * track of a write that goes on to land.
 *
 * @param send - Sends the read once.
 * @param delaysMs - The wait before each further attempt; none sends once.
 * @returns The response, whatever its status.
 * @throws What the last attempt threw, once the attempts are used up.
 */
export async function retryRead(
  send: () => Promise<HttpResponse>,
  delaysMs: readonly number[],
): Promise<HttpResponse> {
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt >= delaysMs.length
    try {
      // eslint-disable-next-line no-await-in-loop -- Attempts run one after another by design.
      const response = await send()
      if (last || !GATEWAY_UNAVAILABLE.has(response.status)) {
        return response
      }
    } catch (error) {
      if (last || !isConnectionFailure(error)) {
        throw error
      }
    }
    // eslint-disable-next-line no-await-in-loop -- Attempts run one after another by design.
    await sleep(delaysMs[attempt])
  }
}

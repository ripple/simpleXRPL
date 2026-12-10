import { randomUUID } from 'node:crypto'

import type { RippleCustody } from '../../../src/index.js'

/** How long Custody gets to create an endpoint the suite needs. */
const CREATE_TIMEOUT_MS = 120_000

/** The trust score a new endpoint is created with (Custody's maximum). */
const TRUST_SCORE = 100

/**
 * An endpoint the party tests pay: the r-address it stands for, the Custody
 * ledger it is registered on, its own destination tag if it carries one, and
 * the alias to create it under when the domain has none.
 */
export interface EndpointSpec {
  readonly alias: string
  readonly address: string
  readonly ledgerId: string
  readonly destinationTag?: number
}

/**
 * Find an unlocked endpoint for an address on a ledger, carrying exactly the
 * wanted destination tag (or none).
 *
 * @param custody - The custodian to read through.
 * @param spec - The endpoint wanted.
 * @returns The endpoint's id, or `undefined` if the domain holds none.
 */
async function findEndpoint(
  custody: RippleCustody,
  spec: EndpointSpec,
): Promise<string | undefined> {
  for await (const endpoint of custody.api.paginate('getEndpoints', {
    path: { domainId: custody.domainId },
    query: { address: [spec.address], ledgerId: [spec.ledgerId] },
  })) {
    const { id, lock, parameters } = endpoint.data
    const tag =
      parameters?.type === 'XRPL' ? parameters.destinationTag : undefined
    if (lock === 'Unlocked' && tag === spec.destinationTag) {
      return id
    }
  }
  return undefined
}

/**
 * Find the endpoint a test pays, creating it the first time the suite runs
 * against a domain. An endpoint is lasting Custody state, so it is made once
 * and found by its address, ledger and tag on every later run.
 *
 * @param custody - The custodian to read and propose through.
 * @param spec - The endpoint wanted.
 * @returns The endpoint's id.
 * @throws {@link Error} if Custody does not create the endpoint.
 */
export async function ensureEndpoint(
  custody: RippleCustody,
  spec: EndpointSpec,
): Promise<string> {
  const existing = await findEndpoint(custody, spec)
  if (existing !== undefined) {
    return existing
  }
  const id = randomUUID()
  const outcome = await custody.api.proposeAndWait(
    {
      type: 'v0_CreateEndpoint',
      id,
      address: spec.address,
      ledgerId: spec.ledgerId,
      alias: spec.alias,
      trustScore: TRUST_SCORE,
      lock: 'Unlocked',
      customProperties: {},
      ...(spec.destinationTag === undefined
        ? {}
        : {
            parameters: {
              type: 'XRPL' as const,
              destinationTag: spec.destinationTag,
            },
          }),
    },
    { timeoutMs: CREATE_TIMEOUT_MS },
  )
  if (!outcome.isSuccess) {
    throw new Error(
      `Custody did not create the endpoint "${spec.alias}": ${
        outcome.reason ?? 'the intent did not succeed'
      }`,
    )
  }
  return id
}

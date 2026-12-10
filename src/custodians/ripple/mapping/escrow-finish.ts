import type { EscrowFinish } from 'xrpl'

import type { PartyRefs } from '../../../domain/index.js'
import type { components } from '../../../generated/custody.js'

import { toDestination } from './destination.js'

/**
 * Map an xrpl `EscrowFinish` to Custody's native `EscrowFinish` operation.
 *
 * @param tx - The `EscrowFinish` transaction.
 * @param refs - The Custody references its addresses were resolved from.
 * @returns The Custody `EscrowFinish` operation.
 */
export function mapEscrowFinish(
  tx: EscrowFinish,
  refs?: PartyRefs,
): components['schemas']['Core_XrplOperation_EscrowFinish'] {
  return {
    type: 'EscrowFinish',
    owner: toDestination(tx.Owner, refs?.Owner),
    offerSequence: Number(tx.OfferSequence),
    condition: tx.Condition,
    fulfillment: tx.Fulfillment,
    credentialIds: tx.CredentialIDs,
  }
}

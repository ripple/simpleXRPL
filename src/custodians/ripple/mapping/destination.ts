import type { BoundPartyRef } from '../../../domain/index.js'
import { IntentValidationError } from '../../../errors.js'
import type { components } from '../../../generated/custody.js'

type TransactionDestination =
  components['schemas']['Core_TransactionDestination']

/**
 * Map an XRPL r-address to a Custody transaction destination.
 *
 * A plain address becomes the `Address` variant. When the address was resolved
 * from one of Custody's own references (see `PartyRef`), that reference is
 * sent instead, as the `Account` or `Endpoint` variant: Custody resolves it to
 * the same address, and the intent names the account or endpoint.
 *
 * A reference replaces the address in what Custody receives, so it is only
 * sent when it was resolved to this very address. Anything else would propose
 * an operation on a different party than the transaction names.
 *
 * @param address - The XRPL r-address the transaction carries.
 * @param bound - The Custody reference the address was resolved from, if any.
 * @returns The Custody destination reference.
 * @throws {@link IntentValidationError} if the reference was resolved to a
 * different address.
 */
export function toDestination(
  address: string,
  bound?: BoundPartyRef,
): TransactionDestination {
  if (bound === undefined) {
    return { address, type: 'Address' }
  }
  if (bound.address !== address) {
    throw new IntentValidationError(
      `A Ripple Custody reference resolved to ${bound.address} was attached ` +
        `to a transaction that names ${address}. Nothing was proposed.`,
    )
  }
  const { ref } = bound
  return 'accountId' in ref
    ? { accountId: ref.accountId, type: 'Account' }
    : { endpointId: ref.endpointId, type: 'Endpoint' }
}

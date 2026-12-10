import type { Payment } from 'xrpl'

import type { PartyRefs } from '../../../domain/index.js'
import type { components } from '../../../generated/custody.js'

import { toPaymentCurrency } from './currency.js'
import { toDestination } from './destination.js'
import { toCustodyIouAmount } from './iou-amount.js'
import { unsupported } from './unsupported.js'

/**
 * Refuse a `Payment` that sets something Custody's operation cannot carry.
 *
 * @param tx - The `Payment` transaction.
 * @throws {@link SignerCapabilityError} if it sets an unsupported field or flag.
 */
function assertRepresentable(tx: Payment): void {
  for (const field of [
    'SendMax',
    'Paths',
    'DeliverMin',
    'DeliverMax',
    'InvoiceID',
    'CredentialIDs',
    'DomainID',
  ] as const) {
    if (tx[field] !== undefined) {
      unsupported('Payment', field)
    }
  }
  if (tx.Flags !== undefined && tx.Flags !== 0) {
    unsupported('Payment', 'Flags')
  }
}

/**
 * Map an xrpl `Payment` to Custody's native operation. Custody has no
 * slot for cross-currency paths (`SendMax`, `Paths`, `DeliverMin`,
 * `DeliverMax`), `InvoiceID`, `CredentialIDs`, `DomainID`, or any `tf*` flag.
 *
 * @param tx - The `Payment` transaction.
 * @param refs - The Custody references its addresses were resolved from.
 * @returns The Custody `Payment` operation.
 */
export function mapPayment(
  tx: Payment,
  refs?: PartyRefs,
): components['schemas']['Core_XrplOperation_Payment'] {
  assertRepresentable(tx)
  const amount = tx.Amount
  const destination = toDestination(tx.Destination, refs?.Destination)
  if (typeof amount === 'string') {
    return {
      type: 'Payment',
      destination,
      amount,
      destinationTag: tx.DestinationTag,
    }
  }
  // An MPT `value` is already an integer count of base units; only an
  // issued-currency decimal needs scaling into Custody's minimum unit.
  return {
    type: 'Payment',
    destination,
    amount:
      'mpt_issuance_id' in amount
        ? amount.value
        : toCustodyIouAmount(amount.value),
    currency: toPaymentCurrency(amount),
    destinationTag: tx.DestinationTag,
  }
}

import type { Payment } from 'xrpl'

import type { PartyRefs } from '../../../domain/index.js'
import type { components } from '../../../generated/custody.js'
import { TF_SPONSOR_CREATED_ACCOUNT } from '../../../sponsorship/rules.js'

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
  const flags = tx.Flags ?? 0
  if (flags !== 0 && !isSponsorCreatedAccount(tx)) {
    unsupported('Payment', 'Flags')
  }
}

/**
 * Whether a payment creates its destination account on the sender's reserve
 * (`tfSponsorCreatedAccount`, and no other flag). Custody carries that flag
 * alone, on an XRP payment.
 *
 * @param tx - The `Payment` transaction.
 * @returns `true` when that is the only flag set.
 */
export function isSponsorCreatedAccount(tx: Payment): boolean {
  return (
    typeof tx.Amount === 'string' && tx.Flags === TF_SPONSOR_CREATED_ACCOUNT
  )
}

/**
 * Map an xrpl `Payment` to Custody's native operation. Custody has no
 * slot for cross-currency paths (`SendMax`, `Paths`, `DeliverMin`,
 * `DeliverMax`), `InvoiceID`, `CredentialIDs`, `DomainID`, or any `tf*` flag
 * but `tfSponsorCreatedAccount` on an XRP payment.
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
      flags: isSponsorCreatedAccount(tx)
        ? ['tfSponsorCreatedAccount']
        : undefined,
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

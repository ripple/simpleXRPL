import type { ConfidentialBatchOperation } from 'xrpl'

import { IntentValidationError } from '../errors.js'

/**
 * The balance an operation changes: the holder's, on one token. A clawback
 * runs as the issuer and changes the balance of the holder it names.
 *
 * @param operation - The operation.
 * @returns A key for the holder's balance of the token.
 */
function balanceOf(operation: ConfidentialBatchOperation): string {
  const holder =
    operation.operation === 'clawback' ? operation.holder : operation.account
  return `${holder}:${operation.mptIssuanceID}`
}

/**
 * Which balances earlier operations in a Batch have left unpredictable. The
 * inbox is what a merge reads; the issuer's copy is what a clawback reads.
 */
interface Unpredictable {
  /** Balances whose inbox was reset, then (in `unknown`) converted into. */
  readonly inbox: { reset: Set<string>; unknown: Set<string> }
  /** Balances whose issuer copy was reset, then converted into. */
  readonly issuerCopy: { reset: Set<string>; unknown: Set<string> }
}

/**
 * Record a conversion into a balance: whatever was reset before it is
 * unknown from here on.
 *
 * @param copy - One of the balance's copies, as tracked so far.
 * @param copy.reset - The balances whose copy was reset.
 * @param copy.unknown - The balances whose copy cannot be predicted.
 * @param balance - The balance converted into.
 */
function convertInto(
  copy: { reset: Set<string>; unknown: Set<string> },
  balance: string,
): void {
  if (copy.reset.has(balance)) {
    copy.unknown.add(balance)
  }
}

/**
 * Refuse an operation that reads a balance the Batch can no longer predict.
 *
 * @param unknown - The balances that cannot be predicted.
 * @param balance - The balance the operation reads.
 * @throws {@link IntentValidationError} if the balance is one of them.
 */
function assertKnown(unknown: ReadonlySet<string>, balance: string): void {
  if (unknown.has(balance)) {
    throw new IntentValidationError(
      'A Batch cannot merge the inbox of, or claw back, a confidential ' +
        'balance that an earlier operation in it reset and a later one ' +
        'converted into: the balance in between cannot be predicted, so ' +
        'the proofs that follow would be rejected. Queue the conversion ' +
        'ahead of the first merge, or use a second Batch.',
    )
  }
}

/**
 * Refuse a Batch whose confidential operations come in an order that would
 * be signed and submitted with a proof the ledger rejects.
 *
 * Merging an inbox resets it, and clawing a holder back resets every balance
 * it has, to a value that cannot be reproduced here. A conversion that
 * follows adds to that value, so the sum is unknown too, and the next merge
 * (which reads the inbox) or clawback (which reads the issuer's copy) would
 * be built from a guess. The Batch builder does not catch this, so it is
 * caught here.
 *
 * @param operations - The Batch's confidential operations, in order.
 * @throws {@link IntentValidationError} if a balance is merged or clawed back
 *   after being reset and converted into earlier in the same Batch.
 */
export function assertPredictableOrder(
  operations: readonly ConfidentialBatchOperation[],
): void {
  const { inbox, issuerCopy }: Unpredictable = {
    inbox: { reset: new Set(), unknown: new Set() },
    issuerCopy: { reset: new Set(), unknown: new Set() },
  }
  for (const operation of operations) {
    const balance = balanceOf(operation)
    switch (operation.operation) {
      case 'convert':
        convertInto(inbox, balance)
        convertInto(issuerCopy, balance)
        break
      case 'mergeInbox':
        assertKnown(inbox.unknown, balance)
        inbox.reset.add(balance)
        break
      case 'clawback':
        assertKnown(issuerCopy.unknown, balance)
        inbox.reset.add(balance)
        issuerCopy.reset.add(balance)
        break
      case 'send':
      case 'convertBack':
      default:
        // Neither resets a balance: each changes it by a known amount.
        break
    }
  }
}

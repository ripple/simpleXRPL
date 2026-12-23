import type {
  Account,
  BatchRequestOperation,
  ConfidentialOperation,
  SignerBuiltOperation,
} from '../domain/index.js'
import { IntentValidationError, SignerCapabilityError } from '../errors.js'

import { isConfidentialInner, isSignerBuiltInner } from './assemble.js'
import type { BatchInner, InnerTransaction } from './assemble.js'

/** The XRPL transaction each confidential operation becomes. */
const TRANSACTION_TYPES = {
  convert: 'ConfidentialMPTConvert',
  convertBack: 'ConfidentialMPTConvertBack',
  mergeInbox: 'ConfidentialMPTMergeInbox',
  send: 'ConfidentialMPTSend',
  clawback: 'ConfidentialMPTClawback',
} as const satisfies Record<ConfidentialOperation['operation'], string>

/** A Batch described for a signer that builds and submits it itself. */
export interface SignerBatch {
  /** The inner transactions this client built, in order. */
  readonly transactions: readonly InnerTransaction[]

  /**
   * Every operation in order, when the signer builds some of them itself;
   * `undefined` when `transactions` is the whole Batch.
   */
  readonly operations?: readonly BatchRequestOperation[]
}

/**
 * Whether an operation is a confidential one the signer builds.
 *
 * @param operation - One operation of a Batch handed to a signer.
 * @returns `true` for a confidential operation.
 */
export function isSignerBuiltOperation(
  operation: BatchRequestOperation,
): operation is SignerBuiltOperation {
  return 'signerBuilt' in operation
}

/**
 * Refuse an order of operations whose proofs the signer cannot build. It
 * builds each one against the ledger as it is before the Batch runs, so a
 * proof for a balance that an earlier operation in the same Batch changes
 * would not hold by the time it is checked. A send and a conversion back
 * carry such a proof; they, and a merge, change the balance it is bound to.
 *
 * @param operations - The operations the signer builds, in order.
 * @throws {@link IntentValidationError} if a spend follows a merge or another
 *   spend of the same balance.
 */
export function assertSignerBuildableOrder(
  operations: readonly ConfidentialOperation[],
): void {
  const changed = new Set<string>()
  for (const operation of operations) {
    const balance = `${operation.account}:${operation.mptIssuanceID}`
    const spends =
      operation.operation === 'send' || operation.operation === 'convertBack'
    if (spends && changed.has(balance)) {
      throw new IntentValidationError(
        `A Batch cannot ${operation.operation === 'send' ? 'send from' : 'convert back'} ` +
          `the confidential balance of ${operation.account} after merging ` +
          'its inbox or spending from it in the same Batch: its signer ' +
          'builds each proof against the balance as it is before the Batch. ' +
          'Use a second Batch, or submit the earlier operation on its own.',
      )
    }
    if (spends || operation.operation === 'mergeInbox') {
      changed.add(balance)
    }
  }
}

/** Who a Batch is described for. */
export interface SignerBatchParties {
  /** The account submitting the Batch. */
  readonly submitter: Account

  /** Resolves an address in the Batch to its account. */
  readonly resolveAccount: (address: string) => Account
}

/**
 * Describe a Batch for a signer that builds it: the transactions this client
 * built, and the confidential operations it leaves to the signer.
 *
 * @param inners - The Batch's operations.
 * @param parties - The submitting account, and how to resolve the others.
 * @returns The transactions, and every operation in order when the signer
 *   builds some of them.
 * @throws {@link SignerCapabilityError} for a confidential operation whose
 *   key this client holds, or whose key another signer holds.
 * @throws {@link IntentValidationError} if the order of the operations is one
 *   the signer cannot build proofs for.
 */
export function describeForSigner(
  inners: readonly BatchInner[],
  parties: SignerBatchParties,
): SignerBatch {
  const { submitter } = parties
  const operations = inners.map((inner): BatchRequestOperation => {
    if (isConfidentialInner(inner)) {
      throw new SignerCapabilityError(
        `A confidential token operation of ${inner.account} cannot go in a ` +
          `Batch that ${submitter.address} submits: its ` +
          `${submitter.signer.kind} signer builds every inner transaction ` +
          'itself, and the confidential key for this one is held on this ' +
          'client. Submit the Batch from an account held by a local or ' +
          'external (KMS/HSM) signer.',
      )
    }
    if (!isSignerBuiltInner(inner)) {
      return inner
    }
    const { account } = inner.signerBuilt
    if (parties.resolveAccount(account).signer !== submitter.signer) {
      throw new SignerCapabilityError(
        `A confidential token operation of ${account} cannot go in a Batch ` +
          `that ${submitter.address} submits: the two accounts are held by ` +
          'different signers, and only the signer holding the confidential ' +
          'key can build the transaction.',
      )
    }
    return inner
  })
  const built = operations.filter(isSignerBuiltOperation)
  assertSignerBuildableOrder(built.map((operation) => operation.signerBuilt))
  return {
    transactions: operations.filter(
      (operation): operation is InnerTransaction =>
        !isSignerBuiltOperation(operation),
    ),
    operations: built.length === 0 ? undefined : operations,
  }
}

/** The fields of a validated inner transaction that a description fixes. */
interface LandedInner {
  readonly TransactionType: string
  readonly Account: string
  readonly MPTokenIssuanceID?: string
  readonly MPTAmount?: string
  readonly Destination?: string
}

/**
 * Whether a validated inner transaction is the one a confidential operation
 * described: its type, account and token, and the amount or destination the
 * caller chose. The proof and ciphertexts are the signer's to fill in.
 *
 * @param operation - The operation as described.
 * @param landed - The inner transaction the ledger recorded.
 * @returns `true` if the transaction carries out the operation.
 */
export function carriesOut(
  operation: ConfidentialOperation,
  landed: LandedInner,
): boolean {
  if (
    landed.TransactionType !== TRANSACTION_TYPES[operation.operation] ||
    landed.Account !== operation.account ||
    landed.MPTokenIssuanceID?.toUpperCase() !==
      operation.mptIssuanceID.toUpperCase()
  ) {
    return false
  }
  if (operation.operation === 'send') {
    return landed.Destination === operation.destination
  }
  if (
    operation.operation === 'convert' ||
    operation.operation === 'convertBack'
  ) {
    return landed.MPTAmount === operation.amount.toString()
  }
  return true
}

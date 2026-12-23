import {
  BatchFlags,
  GlobalFlags,
  convertTxFlagsToNumber,
  prepareConfidentialBatch,
} from 'xrpl'
import type {
  Batch,
  ConfidentialBatchOperation,
  SubmittableTransaction,
  Transaction,
} from 'xrpl'

import { assertPredictableOrder } from '../confidential/batch-order.js'
import { isNotABuildFailure } from '../confidential/build.js'
import { signerHoldsKey } from '../confidential/guards.js'
import { builderClient } from '../confidential/ledger-state.js'
import { withKeypair } from '../confidential/submit.js'
import type { SignerBuiltOperation } from '../domain/index.js'
import { IntentValidationError, SignerCapabilityError } from '../errors.js'
import type { LedgerPort } from '../ports/index.js'

import type { CapturedOperation } from './capture.js'
import type { BatchMode } from './types.js'

/** A Batch needs at least this many inner transactions (a ledger rule). */
export const MIN_BATCH_OPERATIONS = 2

/** A Batch holds at most this many inner transactions (a ledger rule). */
export const MAX_BATCH_OPERATIONS = 8

/** The outer-transaction flag each mode sets. */
const MODE_FLAGS: Readonly<Record<BatchMode, number>> = {
  allOrNothing: BatchFlags.tfAllOrNothing,
  onlyOne: BatchFlags.tfOnlyOne,
  untilFailure: BatchFlags.tfUntilFailure,
  independent: BatchFlags.tfIndependent,
}

/**
 * Read a Batch's mode back from the flags the ledger recorded.
 *
 * @param flags - The outer Batch's `Flags`.
 * @returns The mode, or `undefined` unless exactly one mode flag is set.
 */
export function batchModeOfFlags(flags: unknown): BatchMode | undefined {
  const value = typeof flags === 'number' ? flags : 0
  const modes = Object.entries(MODE_FLAGS)
    // eslint-disable-next-line no-bitwise -- reading ledger flag bits
    .filter(([, flag]) => (value & flag) !== 0)
    .map(([mode]) => mode)
  if (modes.length !== 1) {
    return undefined
  }
  const [mode] = modes
  assertBatchMode(mode)
  return mode
}

/** An inner transaction as a Batch carries it. */
export type InnerTransaction =
  Batch['RawTransactions'][number]['RawTransaction']

/**
 * One operation of a Batch before it is assembled: a built transaction, or a
 * confidential token operation whose transaction can only be built once its
 * place in the Batch is known, by this client or, when the account's signer
 * holds the confidential key, by that signer.
 */
export type BatchInner =
  InnerTransaction | ConfidentialBatchOperation | SignerBuiltOperation

/**
 * Whether an operation is a confidential one this client still has to build.
 *
 * @param inner - The operation.
 * @returns `true` for a confidential operation with a key held here.
 */
export function isConfidentialInner(
  inner: BatchInner,
): inner is ConfidentialBatchOperation {
  return 'operation' in inner
}

/**
 * Whether an operation is a confidential one its account's signer builds.
 *
 * @param inner - The operation.
 * @returns `true` for such an operation.
 */
export function isSignerBuiltInner(
  inner: BatchInner,
): inner is SignerBuiltOperation {
  return 'signerBuilt' in inner
}

/**
 * Whether an operation is a transaction that is already built.
 *
 * @param inner - The operation.
 * @returns `true` unless it is a confidential operation still to be built.
 */
export function isPlainInner(inner: BatchInner): inner is InnerTransaction {
  return !isConfidentialInner(inner) && !isSignerBuiltInner(inner)
}

/** Ledger-generated transaction types, which no account can submit. */
const PSEUDO_TRANSACTIONS: ReadonlySet<string> = new Set([
  'EnableAmendment',
  'SetFee',
  'UNLModify',
])

/**
 * Whether a transaction is one an account can submit (not a pseudo-transaction).
 *
 * @param transaction - The transaction to check.
 * @returns `true` for a submittable transaction.
 */
function isSubmittable(
  transaction: Transaction,
): transaction is SubmittableTransaction {
  return !PSEUDO_TRANSACTIONS.has(transaction.TransactionType)
}

/**
 * Check a caller-supplied mode. The type already restricts it; this guards
 * plain-JavaScript callers, for whom a typo would otherwise build a Batch with
 * no mode flag.
 *
 * @param mode - The mode passed to `batch.submit`.
 * @throws {@link IntentValidationError} if `mode` is not a Batch mode.
 */
export function assertBatchMode(mode: string): asserts mode is BatchMode {
  if (!Object.hasOwn(MODE_FLAGS, mode)) {
    throw new IntentValidationError(
      `Unknown Batch mode '${mode}'. Use one of: ${Object.keys(MODE_FLAGS).join(', ')}.`,
    )
  }
}

/**
 * Check the number of operations against the ledger's limits, so a Batch that
 * can never be accepted fails here with the count instead of on submission.
 *
 * @param count - The number of operations given.
 * @throws {@link IntentValidationError} if there are fewer than 2 or more than 8.
 */
export function assertOperationCount(count: number): void {
  if (count < MIN_BATCH_OPERATIONS || count > MAX_BATCH_OPERATIONS) {
    throw new IntentValidationError(
      `A Batch takes ${MIN_BATCH_OPERATIONS} to ${MAX_BATCH_OPERATIONS} operations; got ${count}.`,
    )
  }
}

/**
 * Mark a built transaction as an inner Batch transaction. The network fields an
 * inner transaction needs (sequence, zero fee, empty signing key) are filled by
 * the ledger's autofill once the whole Batch is assembled.
 *
 * @param transaction - The transaction a write method built.
 * @returns A copy carrying the `tfInnerBatchTxn` flag.
 * @throws {@link IntentValidationError} if the transaction is itself a Batch,
 * or is not one an account can submit.
 */
export function toInnerTransaction(transaction: Transaction): InnerTransaction {
  if (transaction.TransactionType === 'Batch') {
    throw new IntentValidationError('A Batch cannot contain another Batch.')
  }
  if (!isSubmittable(transaction)) {
    throw new IntentValidationError(
      `A Batch cannot contain a ${transaction.TransactionType} transaction.`,
    )
  }
  /* eslint-disable no-bitwise -- combining ledger flag bits; `>>> 0` keeps the result unsigned */
  const flags =
    (convertTxFlagsToNumber(transaction) | GlobalFlags.tfInnerBatchTxn) >>> 0
  /* eslint-enable no-bitwise */
  return { ...transaction, Flags: flags }
}

/**
 * Turn what a queued operation captured into the Batch's operation: its
 * transaction marked as an inner one, or the confidential operation, with
 * the key that will prove it unless the account's signer holds that key.
 *
 * @param captured - What the operation captured.
 * @returns The Batch's operation.
 */
export function toBatchInner(captured: CapturedOperation): BatchInner {
  if (captured.kind === 'transaction') {
    return toInnerTransaction(captured.request.transaction)
  }
  const { account, operation, keypair, ticketSequence } = captured.queued
  if (!signerHoldsKey(account)) {
    return withKeypair(operation, keypair)
  }
  return ticketSequence === undefined
    ? { signerBuilt: operation }
    : { signerBuilt: operation, ticketSequence }
}

/**
 * Assemble the outer Batch transaction around its inner transactions.
 *
 * @param mode - The Batch mode.
 * @param account - The submitting account's address.
 * @param inners - The inner transactions, in execution order.
 * @returns The outer Batch, ready for autofill.
 */
export function buildBatch(
  mode: BatchMode,
  account: string,
  inners: readonly InnerTransaction[],
): Batch {
  return {
    TransactionType: 'Batch',
    Account: account,
    Flags: MODE_FLAGS[mode],
    RawTransactions: inners.map((inner) => ({ RawTransaction: inner })),
  }
}

/**
 * The accounts that must co-sign a Batch, following the ledger's rule: every
 * account that authorizes an inner transaction (its `Delegate` when one is set,
 * otherwise its `Account`), every `Counterparty`, and every sponsor an inner
 * transaction asks to sign (with an empty `SponsorSignature`), except the
 * submitting account, which signs the outer transaction instead.
 *
 * @param account - The submitting account's address.
 * @param inners - The Batch's operations.
 * @returns The distinct co-signer addresses, in first-appearance order.
 */
export function requiredBatchSigners(
  account: string,
  inners: readonly BatchInner[],
): string[] {
  const required = new Set<string>()
  for (const inner of inners) {
    if (isSignerBuiltInner(inner)) {
      required.add(inner.signerBuilt.account)
    } else if (isConfidentialInner(inner)) {
      required.add(inner.account)
    } else {
      required.add(inner.Delegate ?? inner.Account)
      // `Counterparty` exists only on some transaction types.
      const counterparty: unknown = Reflect.get(inner, 'Counterparty')
      if (typeof counterparty === 'string') {
        required.add(counterparty)
      }
      // An empty `SponsorSignature` asks for the sponsor's signature on the
      // Batch; a sponsor drawing on a budget signs nothing.
      if (inner.SponsorSignature !== undefined && inner.Sponsor !== undefined) {
        required.add(inner.Sponsor)
      }
    }
  }
  required.delete(account)
  return Array.from(required)
}

/** A Batch laid out and ready to be assembled and autofilled. */
export interface BatchLayout {
  /** The Batch mode. */
  readonly mode: BatchMode

  /** The submitting account's address. */
  readonly account: string

  /** The operations, in execution order. */
  readonly inners: readonly BatchInner[]

  /** How many accounts co-sign, which the outer fee must cover. */
  readonly signersCount: number
}

/**
 * Assemble and autofill a Batch that carries confidential token operations.
 *
 * A confidential proof is bound to its transaction's sequence number, and to
 * the balance and version the previous operation on the same balance leaves
 * behind. Both depend on the operation's place in the Batch, so the
 * transactions are built here, in order, each against the state predicted
 * from the ones before it, rather than when the operations were queued.
 *
 * @param ledger - The ledger connection to read state and autofill through.
 * @param layout - The Batch's mode, account, operations and co-signer count.
 * @returns The autofilled Batch, with every inner sequence already fixed.
 * @throws {@link IntentValidationError} if an operation cannot be built, or
 *   the order of the operations leaves a balance that cannot be predicted.
 */
async function assembleConfidentialBatch(
  ledger: LedgerPort,
  layout: BatchLayout,
): Promise<Transaction> {
  const inners = builtHere(layout.inners)
  assertPredictableOrder(inners.filter(isConfidentialInner))
  try {
    return await prepareConfidentialBatch(builderClient(ledger), {
      account: layout.account,
      inners,
      batchFlags: MODE_FLAGS[layout.mode],
      signersCount: layout.signersCount,
    })
  } catch (error) {
    if (isNotABuildFailure(error)) {
      throw error
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new IntentValidationError(
      `Could not build the Batch's confidential operations: ${reason}. The ` +
        'usual causes are a confidential balance smaller than an amount, a ' +
        'balance an earlier operation in the Batch reset (a merged inbox, a ' +
        'clawed-back holder), or a confidential key that does not match the ' +
        'one on the ledger.',
      { cause: error },
    )
  }
}

/**
 * Turn a laid-out Batch into the autofilled transaction: every inner
 * sequence assigned and the outer fee priced. Nothing is signed here.
 *
 * @param ledger - The ledger connection to autofill through.
 * @param layout - The Batch's mode, account, operations and co-signer count.
 * @returns The autofilled Batch.
 */
export async function autofillBatch(
  ledger: LedgerPort,
  layout: BatchLayout,
): Promise<Transaction> {
  if (layout.inners.some((inner) => !isPlainInner(inner))) {
    return assembleConfidentialBatch(ledger, layout)
  }
  return ledger.autofill(
    buildBatch(layout.mode, layout.account, layout.inners.filter(isPlainInner)),
    layout.signersCount,
  )
}

/**
 * The operations of a Batch this client assembles, which it can only do when
 * none of them is left to an account's signer to build.
 *
 * @param inners - The Batch's operations.
 * @returns The same operations.
 * @throws {@link SignerCapabilityError} if a signer has to build one.
 */
export function builtHere(
  inners: readonly BatchInner[],
): Array<InnerTransaction | ConfidentialBatchOperation> {
  return inners.map((inner) => {
    if (isSignerBuiltInner(inner)) {
      const { account } = inner.signerBuilt
      throw new SignerCapabilityError(
        `A confidential token operation of ${account} can only go in a ` +
          'Batch that an account of the same signer submits: that signer ' +
          'holds the confidential key and builds the transaction.',
      )
    }
    return inner
  })
}

import { encode } from 'xrpl'
import type { Batch } from 'xrpl'

import type { BatchRequestOperation } from '../domain/index.js'
import { BatchMismatchError } from '../errors.js'

import { carriesOut, isSignerBuiltOperation } from './signer-built.js'

/**
 * Fields the network or the submitting backend fills in on an inner
 * transaction, which the caller's description therefore does not fix.
 */
const BACKEND_ASSIGNED_FIELDS: ReadonlySet<string> = new Set([
  'Sequence',
  'TicketSequence',
  'Fee',
  'SigningPubKey',
  'NetworkID',
])

/**
 * Reduce an inner transaction to what the caller decided, in canonical binary
 * form, so two spellings of the same value compare equal.
 *
 * @param inner - The inner transaction.
 * @returns Its encoding without the backend-assigned fields.
 */
function describedForm(
  inner: Batch['RawTransactions'][number]['RawTransaction'],
): string {
  const described = Object.fromEntries(
    Object.entries(inner).filter(([key]) => !BACKEND_ASSIGNED_FIELDS.has(key)),
  )
  // A transaction minus the fields listed above; the encoder takes any field set.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
  return encode(described as never)
}

/**
 * Whether a landed inner transaction is the one described: the same
 * transaction apart from the backend-assigned fields, or, for a confidential
 * operation the backend built, a transaction that carries it out.
 *
 * @param described - The operation as handed to the backend.
 * @param landed - The inner transaction the ledger recorded.
 * @returns `true` if they match.
 */
function matchesDescription(
  described: BatchRequestOperation,
  landed: Batch['RawTransactions'][number]['RawTransaction'],
): boolean {
  return isSignerBuiltOperation(described)
    ? carriesOut(described.signerBuilt, landed)
    : describedForm(described) === describedForm(landed)
}

/**
 * Say how a landed Batch differs from the described one, if it does.
 *
 * @param described - The Batch as handed to the backend.
 * @param landed - The Batch read back from the ledger.
 * @returns The first difference found, in a few words, or `undefined`.
 */
function batchDifference(
  described: DescribedBatch,
  landed: Batch,
): string | undefined {
  const { batch } = described
  const operations =
    described.operations ??
    batch.RawTransactions.map((raw) => raw.RawTransaction)
  if (landed.Account !== batch.Account) {
    return `it was submitted by ${landed.Account}`
  }
  if (Number(landed.Flags) !== Number(batch.Flags)) {
    return 'its mode differs'
  }
  if (landed.RawTransactions.length !== operations.length) {
    return `it has ${landed.RawTransactions.length} inner transactions`
  }
  const index = operations.findIndex(
    (operation, position) =>
      !matchesDescription(
        operation,
        landed.RawTransactions[position].RawTransaction,
      ),
  )
  return index >= 0 ? `inner transaction ${index + 1} differs` : undefined
}

/** A Batch as it was handed to the backend that built it. */
export interface DescribedBatch {
  /** The outer Batch, with the inner transactions this client built. */
  readonly batch: Batch

  /**
   * Every operation in order, when the backend built some of them itself;
   * otherwise the Batch's own inner transactions are the whole description.
   */
  readonly operations?: readonly BatchRequestOperation[]
}

/**
 * Check that the Batch a backend put on the ledger is the one the caller
 * described: same submitter, same mode, and the same operations in the same
 * order, apart from what the backend fills in.
 *
 * @param described - The Batch as handed to the backend.
 * @param landed - The Batch read back from the ledger.
 * @param txHash - The landed Batch's hash, for the error.
 * @throws {@link BatchMismatchError} if they differ.
 */
export function assertLandedBatchMatches(
  described: DescribedBatch,
  landed: Batch,
  txHash: string | undefined,
): void {
  const difference = batchDifference(described, landed)
  if (difference !== undefined) {
    throw new BatchMismatchError(difference, txHash)
  }
}

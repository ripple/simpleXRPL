import { SimpleXRPLError } from '../errors.js'
import type { SubmissionHost } from '../pipeline/index.js'
import type { LedgerPort } from '../ports/index.js'

import { batchModeOfFlags } from './assemble.js'
import {
  deriveBatchStatus,
  isRecord,
  landedBatchOf,
  notFoundVerdict,
  resolveBatchSteps,
} from './results.js'
import type { LandedBatch } from './results.js'
import type {
  BatchMode,
  BatchRetrieveParams,
  BatchRetrieveResult,
  BatchSummary,
} from './types.js'

/** A transaction hash: 64 hex characters. */
const HASH_PATTERN = /^[0-9A-F]{64}$/iu

/** The facts both reads report about an outer Batch transaction. */
export interface RecordedBatch extends BatchSummary {
  /** The account that submitted the Batch. */
  readonly account: string
}

/** Where a transaction sits in the ledger's history. */
export interface Position {
  /** The transaction's hash. */
  readonly hash: string

  /** The validated ledger it is in. */
  readonly ledgerIndex: number
}

/**
 * Find the transaction inside a ledger record: a `tx` result or one entry of an
 * `account_tx` result. It is under `tx_json` in API version 2, and under `tx`
 * (`account_tx`) or flattened into the record (`tx`) in version 1.
 *
 * @param record - The ledger record.
 * @returns The transaction's fields.
 */
function transactionIn(
  record: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return [record.tx_json, record.tx].find(isRecord) ?? record
}

/**
 * Read a transaction's hash and ledger index from a ledger record.
 *
 * @param record - The ledger record.
 * @returns Its position, or `undefined` if the record lacks either fact.
 */
export function positionOf(
  record: Readonly<Record<string, unknown>>,
): Position | undefined {
  const transaction = transactionIn(record)
  const hash = record.hash ?? transaction.hash
  const ledgerIndex = record.ledger_index ?? transaction.ledger_index
  return typeof hash === 'string' && typeof ledgerIndex === 'number'
    ? { hash, ledgerIndex }
    : undefined
}

/**
 * Read an outer Batch out of a ledger record: a `tx` result or one entry of an
 * `account_tx` result.
 *
 * @param record - The ledger record.
 * @returns The Batch's facts, or `undefined` if the record is not a Batch or
 * lacks one of them.
 */
export function recordedBatchOf(
  record: Readonly<Record<string, unknown>>,
): RecordedBatch | undefined {
  const transaction = transactionIn(record)
  const { Account: account, RawTransactions: inners } = transaction
  const mode: BatchMode | undefined = batchModeOfFlags(transaction.Flags)
  const position = positionOf(record)
  const result = isRecord(record.meta)
    ? record.meta.TransactionResult
    : undefined
  if (
    transaction.TransactionType !== 'Batch' ||
    typeof account !== 'string' ||
    !Array.isArray(inners) ||
    mode === undefined ||
    position === undefined ||
    typeof result !== 'string'
  ) {
    return undefined
  }
  return { ...position, account, mode, result, innerCount: inners.length }
}

/**
 * Ask the ledger for a transaction, once.
 *
 * @param ledger - The ledger to read from.
 * @param hash - The transaction hash.
 * @returns The `tx` result, or `undefined` if the ledger has no validated
 * transaction with that hash.
 * @throws Whatever the request throws, other than "transaction not found".
 */
async function readValidatedTransaction(
  ledger: LedgerPort,
  hash: string,
): Promise<Record<string, unknown> | undefined> {
  let response: { readonly result?: unknown }
  try {
    response = await ledger.request<{ readonly result?: unknown }>({
      command: 'tx',
      transaction: hash,
    })
  } catch (error) {
    if (notFoundVerdict(error) === 'other') {
      throw error
    }
    return undefined
  }
  const { result } = response
  return isRecord(result) && result.validated === true ? result : undefined
}

/**
 * Name the transaction type a `tx` result holds, for an error message.
 *
 * @param record - The `tx` result.
 * @returns The transaction type, or a placeholder.
 */
function transactionTypeOf(record: Readonly<Record<string, unknown>>): string {
  const { TransactionType: type } = transactionIn(record)
  return typeof type === 'string' ? type : 'transaction of another type'
}

/**
 * Read a validated `tx` result as a Batch, with the hash of each of its inner
 * transactions.
 *
 * @param batchID - The transaction's hash, for the error.
 * @param record - The `tx` result.
 * @returns The Batch's facts and its inner transactions.
 * @throws {@link SimpleXRPLError} if the transaction is not a Batch, or carries
 * an inner transaction this version of the SDK cannot encode, which it must
 * to work out that transaction's hash.
 */
function readableBatchOf(
  batchID: string,
  record: Readonly<Record<string, unknown>>,
): { readonly recorded: RecordedBatch; readonly landed: LandedBatch } {
  const recorded = recordedBatchOf(record)
  let landed: LandedBatch | undefined
  try {
    landed = landedBatchOf(record)
  } catch (error) {
    throw new SimpleXRPLError(
      `Transaction ${batchID} is a Batch the SDK cannot read: it carries an ` +
        'inner transaction this version cannot encode.',
      { cause: error },
    )
  }
  if (landed === undefined || recorded === undefined) {
    throw new SimpleXRPLError(
      `Transaction ${batchID} is not a Batch the SDK can read: the ledger ` +
        `returned a ${transactionTypeOf(record)}.`,
    )
  }
  return { recorded, landed }
}

/**
 * Fetch a Batch from the ledger by the hash of its outer transaction, with
 * what happened to each inner transaction. No signer required.
 *
 * The inner transactions the ledger applied are recorded as transactions of
 * their own; the ones the mode left out are not recorded at all. Both are
 * listed, in the order the Batch carries them.
 *
 * @param host - The client the read runs against.
 * @param params - The outer transaction's hash.
 * @returns The Batch, or `data: undefined` if the server has no validated
 * transaction with that hash.
 * @throws {@link SimpleXRPLError} if `hash` is not a transaction hash, or the
 * transaction it names is not a Batch the SDK can read.
 * @throws {@link BatchOutcomeUnknownError} if the Batch was found but the
 * ledger gave no definite answer for one of its inner transactions.
 */
export async function retrieveBatch(
  host: SubmissionHost,
  params: BatchRetrieveParams,
): Promise<BatchRetrieveResult> {
  if (!HASH_PATTERN.test(params.hash)) {
    throw new SimpleXRPLError(
      '`hash` must be a transaction hash: 64 hexadecimal characters.',
    )
  }
  const batchID = params.hash.toUpperCase()
  const record = await readValidatedTransaction(host.ledger, batchID)
  if (record === undefined) {
    return { batchID, data: undefined }
  }
  const { recorded, landed } = readableBatchOf(batchID, record)
  const { account, mode, result, ledgerIndex } = recorded
  const inner = await resolveBatchSteps({
    ledger: host.ledger,
    batch: landed.batch,
    hashes: landed.hashes,
    txHash: batchID,
    ledgerIndex,
  })
  return {
    batchID,
    data: {
      outer: { hash: batchID, account, mode, result, ledgerIndex },
      status: deriveBatchStatus(mode, inner),
      inner,
    },
  }
}

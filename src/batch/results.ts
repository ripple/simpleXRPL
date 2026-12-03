import { encode, hashes } from 'xrpl'
import type { Batch, TxResponse } from 'xrpl'

import { engineResultOf } from '../custodians/on-ledger-result.js'
import { sleep } from '../custodians/poll-schedule.js'
import { BatchMismatchError, BatchOutcomeUnknownError } from '../errors.js'
import type { LedgerPort } from '../ports/index.js'

import { BATCH_NOT_APPLIED } from './types.js'
import type { BatchMode, BatchStatus, BatchStep } from './types.js'

const TES_SUCCESS = 'tesSUCCESS'

/** How many times to ask for an inner transaction before giving up on an answer. */
const LOOKUP_ATTEMPTS = 5

/** The default pause between those attempts. */
const LOOKUP_RETRY_MS = 1000

/** Inputs for {@link resolveBatchSteps}. */
export interface ResolveBatchStepsOptions {
  /** The ledger to read results from. */
  readonly ledger: LedgerPort

  /** The submitted Batch, as autofilled (inner sequences final). */
  readonly batch: Batch

  /** The inner transaction hashes, index-aligned with `batch.RawTransactions`. */
  readonly hashes: readonly string[]

  /** The hash of the outer Batch transaction, reported if the lookup fails. */
  readonly txHash?: string

  /**
   * The validated ledger the outer Batch landed in. Inner transactions are
   * applied in that same ledger or not at all, so the search is pinned to it.
   */
  readonly ledgerIndex?: number

  /** Pause between retries, in milliseconds. */
  readonly retryDelayMs?: number
}

/**
 * Read whether a `tx` lookup failed because the transaction does not exist, and
 * whether the server searched the whole requested range before saying so.
 *
 * @param error - What the ledger request threw.
 * @returns The `searched_all` verdict for a not-found error (`undefined` when
 * the server gave none), or `'other'` for any other failure.
 */
export function notFoundVerdict(error: unknown): boolean | undefined | 'other' {
  if (typeof error !== 'object' || error === null) {
    return 'other'
  }
  const data: unknown = Reflect.get(error, 'data')
  if (
    typeof data !== 'object' ||
    data === null ||
    Reflect.get(data, 'error') !== 'txnNotFound'
  ) {
    return 'other'
  }
  const searchedAll: unknown = Reflect.get(data, 'searched_all')
  return typeof searchedAll === 'boolean' ? searchedAll : undefined
}

/**
 * Whether an inner transaction's metadata names a different Batch as the one
 * that applied it. The ledger records the applying Batch as `ParentBatchID`,
 * so an inner transaction that two Batches carry is credited to the right one.
 *
 * @param response - The inner transaction's `tx` response.
 * @param txHash - The hash of the outer Batch being read, if known.
 * @returns `true` only when the metadata names another Batch.
 */
function appliedByAnotherBatch(
  response: TxResponse,
  txHash: string | undefined,
): boolean {
  const { meta } = response.result
  if (txHash === undefined || meta === undefined || typeof meta === 'string') {
    return false
  }
  const parent: unknown = Reflect.get(meta, 'ParentBatchID')
  return (
    typeof parent === 'string' && parent.toUpperCase() !== txHash.toUpperCase()
  )
}

/** Thrown inside the lookup while the ledger has not given a definite answer. */
class LookupInconclusive extends Error {}

/**
 * Ask the ledger once for an inner transaction.
 *
 * @param options - The ledger and the pinned ledger index.
 * @param hash - The inner transaction's hash.
 * @returns Its result code, or `undefined` if it was definitely not applied.
 * @throws {@link LookupInconclusive} if this answer settles nothing: the
 * request failed, the transaction is not validated yet, or the server did not
 * confirm it searched the pinned ledger.
 */
async function askOnce(
  options: ResolveBatchStepsOptions,
  hash: string,
): Promise<string | undefined> {
  const { ledger, ledgerIndex } = options
  const pinned = ledgerIndex !== undefined
  let response: TxResponse
  try {
    response = await ledger.request<TxResponse>({
      command: 'tx',
      transaction: hash,
      ...(pinned ? { min_ledger: ledgerIndex, max_ledger: ledgerIndex } : {}),
    })
  } catch (error) {
    const searchedAll = notFoundVerdict(error)
    // Without a pinned ledger there is no stronger answer to wait for.
    if (searchedAll === true || (searchedAll === undefined && !pinned)) {
      return undefined
    }
    throw new LookupInconclusive('lookup failed', { cause: error })
  }
  const result = engineResultOf(response)
  if (response.result.validated && result !== undefined) {
    return appliedByAnotherBatch(response, options.txHash) ? undefined : result
  }
  throw new LookupInconclusive('not validated yet')
}

/**
 * Look one inner transaction up on the ledger, retrying until the answer is
 * definite.
 *
 * An inner transaction the Batch's mode left out simply does not exist, and an
 * absent transaction is also what a server that is slightly behind reports. The
 * lookup is therefore pinned to the outer Batch's ledger: within one validated
 * ledger "not found" is final, but only once the server confirms
 * (`searched_all: true`) that it searched that ledger. Anything short of that,
 * including a failed request, is retried rather than read as "not applied".
 *
 * @param options - The ledger, the pinned ledger index and the retry pause.
 * @param hash - The inner transaction's hash.
 * @returns Its result code, or `undefined` if it was not applied.
 * @throws {@link LookupInconclusive} if the server never confirms either way.
 */
async function lookupResult(
  options: ResolveBatchStepsOptions,
  hash: string,
): Promise<string | undefined> {
  let last: unknown
  for (let attempt = 0; attempt < LOOKUP_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      // eslint-disable-next-line no-await-in-loop -- a sequential retry
      await sleep(options.retryDelayMs ?? LOOKUP_RETRY_MS)
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- a sequential retry
      return await askOnce(options, hash)
    } catch (error) {
      last = error
    }
  }
  throw last
}

/** A Batch as the ledger recorded it. */
export interface LandedBatch {
  /** The validated outer Batch, with its inner transactions as applied. */
  readonly batch: Batch

  /** The inner transaction hashes, index-aligned with `batch.RawTransactions`. */
  readonly hashes: readonly string[]

  /** The validated ledger the outer Batch is in, when the server reports it. */
  readonly ledgerIndex?: number
}

/**
 * Narrow a value to a plain object, for reading untyped ledger JSON.
 *
 * @param value - The value to check.
 * @returns `true` for a non-null object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Read a Batch out of a `tx` response, whichever API version shaped it: the
 * transaction is nested under `tx_json` in version 2 and flattened into the
 * result in version 1.
 *
 * @param result - The `tx` response's `result`.
 * @returns The Batch and its ledger index, or `undefined` if the response is
 * not a validated Batch.
 */
export function landedBatchOf(result: unknown): LandedBatch | undefined {
  if (!isRecord(result) || result.validated !== true) {
    return undefined
  }
  const transaction = isRecord(result.tx_json) ? result.tx_json : result
  if (
    transaction.TransactionType !== 'Batch' ||
    !Array.isArray(transaction.RawTransactions)
  ) {
    return undefined
  }
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the ledger's own Batch, checked above
  const batch = transaction as unknown as Batch
  const ledgerIndex = result.ledger_index ?? transaction.ledger_index
  return {
    batch,
    hashes: batch.RawTransactions.map((raw) =>
      hashes.hashSignedTx(raw.RawTransaction),
    ),
    ledgerIndex: typeof ledgerIndex === 'number' ? ledgerIndex : undefined,
  }
}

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
 * Say how a landed Batch differs from the described one, if it does.
 *
 * @param described - The Batch as handed to the backend.
 * @param landed - The Batch read back from the ledger.
 * @returns The first difference found, in a few words, or `undefined`.
 */
function batchDifference(described: Batch, landed: Batch): string | undefined {
  if (landed.Account !== described.Account) {
    return `it was submitted by ${landed.Account}`
  }
  if (Number(landed.Flags) !== Number(described.Flags)) {
    return 'its mode differs'
  }
  if (landed.RawTransactions.length !== described.RawTransactions.length) {
    return `it has ${landed.RawTransactions.length} inner transactions`
  }
  const index = described.RawTransactions.findIndex(
    (raw, position) =>
      describedForm(raw.RawTransaction) !==
      describedForm(landed.RawTransactions[position].RawTransaction),
  )
  return index >= 0 ? `inner transaction ${index + 1} differs` : undefined
}

/**
 * Check that the Batch a backend put on the ledger is the one the caller
 * described: same submitter, same mode, and the same inner transactions in the
 * same order, apart from the fields the backend assigns.
 *
 * @param described - The Batch as handed to the backend.
 * @param landed - The Batch read back from the ledger.
 * @param txHash - The landed Batch's hash, for the error.
 * @throws {@link BatchMismatchError} if they differ.
 */
export function assertLandedBatchMatches(
  described: Batch,
  landed: Batch,
  txHash: string | undefined,
): void {
  const difference = batchDifference(described, landed)
  if (difference !== undefined) {
    throw new BatchMismatchError(difference, txHash)
  }
}

/** Inputs for {@link readLandedBatch}. */
export interface ReadLandedBatchOptions {
  /** The ledger to read from. */
  readonly ledger: LedgerPort

  /** The hash of the validated outer Batch transaction. */
  readonly txHash: string | undefined

  /** Pause between retries, in milliseconds. */
  readonly retryDelayMs?: number
}

/**
 * Read a validated Batch back from the ledger, for a Batch the SDK did not
 * assemble itself: the backend that built it chose the inner sequence numbers,
 * so the inner hashes are only known from what the ledger recorded.
 *
 * @param options - The ledger and the outer transaction's hash.
 * @returns The Batch as recorded, its inner hashes and its ledger index.
 * @throws {@link BatchOutcomeUnknownError} if the hash is unknown or the ledger
 * does not return the validated Batch.
 */
export async function readLandedBatch(
  options: ReadLandedBatchOptions,
): Promise<LandedBatch> {
  const { ledger, txHash } = options
  let last: unknown
  for (
    let attempt = 0;
    txHash !== undefined && attempt < LOOKUP_ATTEMPTS;
    attempt += 1
  ) {
    if (attempt > 0) {
      // eslint-disable-next-line no-await-in-loop -- a sequential retry
      await sleep(options.retryDelayMs ?? LOOKUP_RETRY_MS)
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- a sequential retry
      const response = await ledger.request<{ result?: unknown }>({
        command: 'tx',
        transaction: txHash,
      })
      const landed = landedBatchOf(response.result)
      if (landed !== undefined) {
        return landed
      }
    } catch (error) {
      last = error
    }
  }
  throw new BatchOutcomeUnknownError(
    { txHash, innerHashes: [] },
    { cause: last },
  )
}

/**
 * Work out what happened to every inner transaction of a submitted Batch.
 *
 * @param options - The ledger, the Batch and its inner hashes.
 * @returns One step per inner transaction, in order.
 * @throws {@link BatchOutcomeUnknownError} if the ledger does not give a
 * definite answer for every inner transaction.
 */
export async function resolveBatchSteps(
  options: ResolveBatchStepsOptions,
): Promise<BatchStep[]> {
  const results: Array<string | undefined> = []
  try {
    // One at a time: a burst of lookups is what gets a client rate-limited.
    for (const hash of options.hashes) {
      // eslint-disable-next-line no-await-in-loop -- sequential by design
      results.push(await lookupResult(options, hash))
    }
  } catch (error) {
    // The Batch is already on the ledger. Say so, with what the caller needs to
    // find out what happened, instead of surfacing a bare transport error that
    // reads like a failed submission.
    throw new BatchOutcomeUnknownError(
      { txHash: options.txHash, innerHashes: options.hashes },
      { cause: error instanceof LookupInconclusive ? error.cause : error },
    )
  }
  return options.batch.RawTransactions.map((raw, index) => {
    const inner = raw.RawTransaction
    const result = results[index]
    return {
      hash: options.hashes[index],
      transactionType: inner.TransactionType,
      account: inner.Account,
      result: result ?? BATCH_NOT_APPLIED,
      applied: result !== undefined,
    }
  })
}

/**
 * Judge a Batch from its inner results. The outer transaction succeeds even
 * when every inner one fails, so the status has to come from the steps.
 *
 * @param mode - The Batch mode.
 * @param steps - The inner results.
 * @returns `success`, `partial` or `failed`.
 */
export function deriveBatchStatus(
  mode: BatchMode,
  steps: readonly BatchStep[],
): BatchStatus {
  const succeeded = steps.filter((step) => step.result === TES_SUCCESS).length
  if (succeeded === 0) {
    return 'failed'
  }
  // `onlyOne` intends exactly one success; `allOrNothing` cannot end with some.
  if (mode === 'onlyOne' || succeeded === steps.length) {
    return 'success'
  }
  return mode === 'allOrNothing' ? 'failed' : 'partial'
}

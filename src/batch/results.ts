import type { Batch, TxResponse } from 'xrpl'

import { engineResultOf } from '../custodians/on-ledger-result.js'
import { sleep } from '../custodians/poll-schedule.js'
import { BatchOutcomeUnknownError } from '../errors.js'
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
function notFoundVerdict(error: unknown): boolean | undefined | 'other' {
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
    return result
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

import type { Batch, TxResponse } from 'xrpl'

import { engineResultOf } from '../custodians/on-ledger-result.js'
import { sleep } from '../custodians/poll-schedule.js'
import { SimpleXRPLError } from '../errors.js'
import type { LedgerPort } from '../ports/index.js'

import { BATCH_NOT_APPLIED } from './types.js'
import type { BatchMode, BatchStatus, BatchStep } from './types.js'

const TES_SUCCESS = 'tesSUCCESS'

/** How many times to ask for an inner transaction the server cannot yet rule out. */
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

/**
 * Look one inner transaction up on the ledger.
 *
 * An inner transaction the Batch's mode left out simply does not exist, and an
 * absent transaction is also what a server that is slightly behind reports. The
 * lookup is therefore pinned to the outer Batch's ledger: within one validated
 * ledger "not found" is final, and the server says (`searched_all`) whether it
 * actually had that ledger to search.
 *
 * @param options - The ledger, the pinned ledger index and the retry pause.
 * @param hash - The inner transaction's hash.
 * @returns Its result code, or `undefined` if it was not applied.
 * @throws {@link SimpleXRPLError} if the server never confirms either way.
 */
async function lookupResult(
  options: ResolveBatchStepsOptions,
  hash: string,
): Promise<string | undefined> {
  const { ledger, ledgerIndex } = options
  const range =
    ledgerIndex === undefined
      ? {}
      : { min_ledger: ledgerIndex, max_ledger: ledgerIndex }

  for (let attempt = 0; attempt < LOOKUP_ATTEMPTS; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- a sequential retry
      const response = await ledger.request<TxResponse>({
        command: 'tx',
        transaction: hash,
        ...range,
      })
      const result = engineResultOf(response)
      if (response.result.validated && result !== undefined) {
        return result
      }
    } catch (error) {
      const searchedAll = notFoundVerdict(error)
      if (searchedAll === 'other') {
        throw error
      }
      // Final unless the server says it could not search the pinned ledger.
      if (searchedAll !== false) {
        return undefined
      }
    }
    // eslint-disable-next-line no-await-in-loop -- a sequential retry
    await sleep(options.retryDelayMs ?? LOOKUP_RETRY_MS)
  }
  throw new SimpleXRPLError(
    `The Batch was submitted, but the ledger did not confirm what happened to inner transaction ${hash}. ` +
      'Look it up by hash to see whether it was applied.',
  )
}

/**
 * Work out what happened to every inner transaction of a submitted Batch.
 *
 * @param options - The ledger, the Batch and its inner hashes.
 * @returns One step per inner transaction, in order.
 */
export async function resolveBatchSteps(
  options: ResolveBatchStepsOptions,
): Promise<BatchStep[]> {
  const results = await Promise.all(
    options.hashes.map(async (hash) => lookupResult(options, hash)),
  )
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

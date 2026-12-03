import type { Batch } from 'xrpl'

import {
  deriveBatchStatus,
  resolveBatchSteps,
} from '../../../src/batch/results.js'
import {
  BATCH_NOT_APPLIED,
  BatchOutcomeUnknownError,
} from '../../../src/index.js'
import type {
  BatchMode,
  BatchStatus,
  BatchStep,
  LedgerPort,
  LedgerRequest,
} from '../../../src/index.js'

import { OUTER_HASH, failureOf, txnNotFound } from './batch-fixture.js'

/** The part of a `tx` response the lookup reads. */
interface TxLookup {
  readonly result: {
    readonly validated: boolean
    readonly meta?: { readonly TransactionResult: string }
  }
}

const HASH_A = 'A'.repeat(64)
const HASH_B = 'B'.repeat(64)

const BATCH: Batch = {
  TransactionType: 'Batch',
  Account: 'rOuter',
  RawTransactions: [
    {
      RawTransaction: {
        TransactionType: 'Payment',
        Account: 'rOuter',
        Destination: 'rDest',
        Amount: '1',
      },
    },
    {
      RawTransaction: { TransactionType: 'AccountSet', Account: 'rOther' },
    },
  ],
}

/**
 * A ledger whose `tx` lookups are answered by `answer`, one call at a time.
 *
 * @param answer - Returns a result code, or throws like the ledger would.
 * @returns The ledger and the requests it received.
 */
function lookupLedger(
  answer: (req: LedgerRequest, attempt: number) => TxLookup,
): {
  ledger: LedgerPort
  requests: LedgerRequest[]
} {
  const requests: LedgerRequest[] = []
  const attempts = new Map<string, number>()
  const ledger: LedgerPort = {
    autofill: async (tx) => tx,
    submit: async () => ({}) as never,
    submitAndWait: async () => ({}) as never,
    async request<T>(req: LedgerRequest): Promise<T> {
      requests.push(req)
      const hash = String(req.transaction)
      const attempt = attempts.get(hash) ?? 0
      attempts.set(hash, attempt + 1)
      return answer(req, attempt) as unknown as T
    },
  }
  return { ledger, requests }
}

/**
 * A validated `tx` response with the given result code.
 *
 * @param result - The engine result.
 * @param validated - Whether the ledger reports it validated.
 * @returns The response.
 */
function found(result: string | undefined, validated = true): TxLookup {
  return {
    result: {
      validated,
      meta: result === undefined ? undefined : { TransactionResult: result },
    },
  }
}

describe('resolveBatchSteps', () => {
  it('reports applied and left-out inner transactions, in order', async () => {
    const { ledger, requests } = lookupLedger((req) => {
      if (req.transaction === HASH_B) {
        throw txnNotFound(true)
      }
      return found('tesSUCCESS')
    })
    const steps = await resolveBatchSteps({
      ledger,
      batch: BATCH,
      hashes: [HASH_A, HASH_B],
      ledgerIndex: 77,
    })
    expect(steps).toStrictEqual([
      {
        hash: HASH_A,
        transactionType: 'Payment',
        account: 'rOuter',
        result: 'tesSUCCESS',
        applied: true,
      },
      {
        hash: HASH_B,
        transactionType: 'AccountSet',
        account: 'rOther',
        result: BATCH_NOT_APPLIED,
        applied: false,
      },
    ])
    // Each lookup is pinned to the ledger the outer Batch landed in.
    expect(requests).toHaveLength(2)
    for (const req of requests) {
      expect(req).toMatchObject({
        command: 'tx',
        min_ledger: 77,
        max_ledger: 77,
      })
    }
  })

  it('retries while the server has not searched the pinned ledger', async () => {
    // `searched_all: false` means "I don't have that ledger yet", not "absent".
    const { ledger, requests } = lookupLedger((_req, attempt) => {
      if (attempt < 2) {
        throw txnNotFound(false)
      }
      return found('tecUNFUNDED_PAYMENT')
    })
    const steps = await resolveBatchSteps({
      ledger,
      batch: BATCH,
      hashes: [HASH_A, HASH_B],
      ledgerIndex: 77,
      retryDelayMs: 0,
    })
    expect(steps.map((step) => step.result)).toEqual([
      'tecUNFUNDED_PAYMENT',
      'tecUNFUNDED_PAYMENT',
    ])
    expect(steps.every((step) => step.applied)).toBe(true)
    expect(requests).toHaveLength(6)
  })

  it('retries a response that is not yet validated or has no result', async () => {
    const { ledger } = lookupLedger((_req, attempt) => {
      if (attempt === 0) {
        return found('tesSUCCESS', false)
      }
      if (attempt === 1) {
        return found(undefined)
      }
      return found('tesSUCCESS')
    })
    const steps = await resolveBatchSteps({
      ledger,
      batch: BATCH,
      hashes: [HASH_A, HASH_B],
      ledgerIndex: 77,
      retryDelayMs: 0,
    })
    expect(steps.map((step) => step.result)).toEqual([
      'tesSUCCESS',
      'tesSUCCESS',
    ])
  })

  it('treats a plain not-found as final when no ledger was pinned', async () => {
    const { ledger, requests } = lookupLedger(() => {
      throw txnNotFound(undefined)
    })
    const steps = await resolveBatchSteps({
      ledger,
      batch: BATCH,
      hashes: [HASH_A, HASH_B],
    })
    expect(steps.map((step) => step.applied)).toEqual([false, false])
    expect(requests[0]).not.toHaveProperty('min_ledger')
  })

  it('does not read a pinned not-found as final unless the server searched the ledger', async () => {
    // Some servers answer `txnNotFound` with no `searched_all` at all. With the
    // ledger pinned that settles nothing, so it must not surface as "not applied".
    const { ledger } = lookupLedger((_req, attempt) => {
      if (attempt === 0) {
        throw txnNotFound(undefined)
      }
      return found('tesSUCCESS')
    })
    const steps = await resolveBatchSteps({
      ledger,
      batch: BATCH,
      hashes: [HASH_A, HASH_B],
      ledgerIndex: 77,
      retryDelayMs: 0,
    })
    expect(steps.map((step) => step.result)).toEqual([
      'tesSUCCESS',
      'tesSUCCESS',
    ])
  })

  it('recovers from a failed lookup by asking again', async () => {
    const { ledger, requests } = lookupLedger((req, attempt) => {
      if (req.transaction === HASH_A && attempt === 0) {
        throw new Error('slowDown')
      }
      return found('tesSUCCESS')
    })
    const steps = await resolveBatchSteps({
      ledger,
      batch: BATCH,
      hashes: [HASH_A, HASH_B],
      ledgerIndex: 77,
      retryDelayMs: 0,
    })
    expect(steps.map((step) => step.result)).toEqual([
      'tesSUCCESS',
      'tesSUCCESS',
    ])
    // One at a time, in order: the retry finishes before the next lookup starts.
    expect(requests.map((req) => String(req.transaction))).toEqual([
      HASH_A,
      HASH_A,
      HASH_B,
    ])
  })

  it.each([
    ['the server never searches the pinned ledger', txnNotFound(false)],
    ['the server never says whether it searched', txnNotFound(undefined)],
    ['every lookup fails in transit', new Error('socket closed')],
    [
      'the ledger keeps returning another error',
      Object.assign(new Error('x'), { data: { error: 'slowDown' } }),
    ],
    ['the port rejects with a non-error', 'boom'],
  ])(
    'reports the outcome as unknown, not as a failed submit, when %s',
    async (_name, error) => {
      const { ledger, requests } = lookupLedger(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- a ledger port may reject with anything
        throw error
      })
      const failure = await failureOf(
        resolveBatchSteps({
          ledger,
          batch: BATCH,
          hashes: [HASH_A, HASH_B],
          txHash: OUTER_HASH,
          ledgerIndex: 77,
          retryDelayMs: 0,
        }),
      )

      // The Batch is on the ledger. The caller gets its hash and the inner
      // hashes to check, and is told not to send it again.
      expect(failure).toBeInstanceOf(BatchOutcomeUnknownError)
      const unknown = failure as BatchOutcomeUnknownError
      expect(unknown.txHash).toBe(OUTER_HASH)
      expect(unknown.innerHashes).toEqual([HASH_A, HASH_B])
      expect(unknown.cause).toBe(error)
      expect(unknown.message).toMatch(/do not submit it again/u)
      // It stops at the first inner transaction it cannot settle.
      expect(requests).toHaveLength(5)
    },
  )

  it('reports a transaction that never validates as unknown', async () => {
    const { ledger } = lookupLedger(() => found('tesSUCCESS', false))
    await expect(
      resolveBatchSteps({
        ledger,
        batch: BATCH,
        hashes: [HASH_A, HASH_B],
        ledgerIndex: 77,
        retryDelayMs: 0,
      }),
    ).rejects.toBeInstanceOf(BatchOutcomeUnknownError)
  })
})

describe('deriveBatchStatus', () => {
  const step = (result: string): BatchStep => ({
    hash: HASH_A,
    transactionType: 'Payment',
    account: 'rOuter',
    result,
    applied: result !== BATCH_NOT_APPLIED,
  })
  const OK = 'tesSUCCESS'
  const TEC = 'tecUNFUNDED_PAYMENT'
  const NO = BATCH_NOT_APPLIED

  it.each<[BatchMode, string[], BatchStatus]>([
    ['allOrNothing', [OK, OK], 'success'],
    ['allOrNothing', [NO, NO], 'failed'],
    // Cannot happen on a real ledger, but must never read as success.
    ['allOrNothing', [OK, NO], 'failed'],
    ['onlyOne', [NO, OK, NO], 'success'],
    ['onlyOne', [TEC, OK, NO], 'success'],
    ['onlyOne', [TEC, TEC, TEC], 'failed'],
    ['untilFailure', [OK, OK, OK], 'success'],
    ['untilFailure', [OK, TEC, NO], 'partial'],
    ['untilFailure', [TEC, NO, NO], 'failed'],
    ['independent', [OK, OK], 'success'],
    ['independent', [TEC, OK], 'partial'],
    ['independent', [TEC, TEC], 'failed'],
  ])('%s %j → %s', (mode, results, status) => {
    expect(deriveBatchStatus(mode, results.map(step))).toBe(status)
  })
})

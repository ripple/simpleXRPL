import { BatchFlags, GlobalFlags, Wallet, hashes } from 'xrpl'
import type { Batch, Transaction } from 'xrpl'

import {
  BATCH_NOT_APPLIED,
  BatchOutcomeUnknownError,
  LocalSigner,
  SimpleXRPL,
  SimpleXRPLError,
} from '../../../src/index.js'
import type {
  LedgerPort,
  LedgerRequest,
  SimpleXRPLClient,
} from '../../../src/index.js'

import { failureOf, txnNotFound } from './batch-fixture.js'

type Inner = Batch['RawTransactions'][number]['RawTransaction']
type Json = Record<string, unknown>

const SUBMITTER = Wallet.generate()
const OTHER = Wallet.generate().classicAddress
const DESTINATION = Wallet.generate().classicAddress

const OUTER_HASH = 'AB'.repeat(32)
const LEDGER_INDEX = 4200

/**
 * An inner payment as the ledger records it inside a Batch.
 *
 * @param account - The paying account.
 * @param sequence - Its sequence number, which makes the hash unique.
 * @returns The inner transaction.
 */
function payment(account: string, sequence: number): Inner {
  return {
    TransactionType: 'Payment',
    Account: account,
    Destination: DESTINATION,
    Amount: '1000',
    Flags: GlobalFlags.tfInnerBatchTxn,
    Sequence: sequence,
    Fee: '0',
    SigningPubKey: '',
  }
}

/**
 * An outer Batch as the ledger records it.
 *
 * @param inners - The inner transactions.
 * @param overrides - Outer fields to add or replace.
 * @returns The Batch.
 */
function batchOf(inners: readonly Inner[], overrides: Json = {}): Json {
  return {
    TransactionType: 'Batch',
    Account: SUBMITTER.classicAddress,
    Flags: BatchFlags.tfAllOrNothing,
    Sequence: 10,
    RawTransactions: inners.map((inner) => ({ RawTransaction: inner })),
    ...overrides,
  }
}

/**
 * A ledger record in API version 2 form: one `tx` result, or one entry of an
 * `account_tx` result.
 *
 * @param transaction - The transaction.
 * @param overrides - Record fields to add or replace.
 * @returns The record.
 */
function record(transaction: Json, overrides: Json = {}): Json {
  return {
    tx_json: transaction,
    hash: OUTER_HASH,
    ledger_index: LEDGER_INDEX,
    meta: { TransactionResult: 'tesSUCCESS' },
    validated: true,
    ...overrides,
  }
}

/** A fake ledger and the requests it received. */
interface ReadLedger {
  readonly ledger: LedgerPort
  readonly requests: LedgerRequest[]
}

/**
 * A ledger that answers `tx` from a table of records by hash (anything else is
 * "not found" in the searched range) and `account_tx` from an account history,
 * honouring `ledger_index_max` and paging the way xrpld does.
 *
 * @param options - The records and the history.
 * @param options.records - `tx` results by transaction hash.
 * @param options.history - The account's transactions, newest first.
 * @param options.pageSize - Entries per `account_tx` page (default: all).
 * @param options.historyFailure - Thrown by every `account_tx` request.
 * @returns The ledger and its request log.
 */
function readLedger(options: {
  records?: Readonly<Record<string, Json | Error>>
  history?: readonly Json[]
  pageSize?: number
  historyFailure?: Error
}): ReadLedger {
  const requests: LedgerRequest[] = []
  const history = options.history ?? []
  const pageSize = options.pageSize ?? Math.max(history.length, 1)
  return {
    requests,
    ledger: {
      autofill: async (tx: Transaction): Promise<Transaction> => tx,
      submit: async () => ({}) as never,
      submitAndWait: async () => ({}) as never,
      async request<T>(req: LedgerRequest): Promise<T> {
        requests.push(req)
        if (req.command === 'account_tx') {
          if (options.historyFailure !== undefined) {
            throw options.historyFailure
          }
          const newest = Number(req.ledger_index_max)
          const range = history.filter(
            (entry) => newest < 0 || ledgerIndexOf(entry) <= newest,
          )
          const offset = (req.marker as { offset: number } | undefined)?.offset
          const from = offset ?? 0
          const next = from + pageSize
          return {
            result: {
              transactions: range.slice(from, next),
              marker: next < range.length ? { offset: next } : undefined,
            },
          } as T
        }
        const found = options.records?.[String(req.transaction)]
        if (found === undefined) {
          throw txnNotFound(true)
        }
        if (found instanceof Error) {
          throw found
        }
        return { result: found } as T
      },
    },
  }
}

/**
 * The ledger index of an `account_tx` entry, in either API version's form.
 *
 * @param entry - The entry.
 * @returns Its ledger index.
 */
function ledgerIndexOf(entry: Json): number {
  const nested = (entry.tx as Json | undefined)?.ledger_index
  return Number(entry.ledger_index ?? nested)
}

/**
 * A client with no signer: reads must work without one.
 *
 * @param ledger - The ledger to read from.
 * @returns The client.
 */
async function readOnlyClient(ledger: LedgerPort): Promise<SimpleXRPLClient> {
  return SimpleXRPL.init({ xrpldUrl: 'wss://x.invalid', ledger })
}

/**
 * A client whose primary account is `SUBMITTER`.
 *
 * @param ledger - The ledger to read from.
 * @returns The client.
 */
async function signerClient(ledger: LedgerPort): Promise<SimpleXRPLClient> {
  return SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    signers: [LocalSigner.fromSeed(SUBMITTER.seed as string)],
    ledger,
  })
}

/**
 * The `tx` result of an applied inner transaction.
 *
 * @param inner - The inner transaction.
 * @param result - Its result code.
 * @param parent - The Batch the ledger says applied it.
 * @returns The record.
 */
function innerRecord(inner: Inner, result: string, parent = OUTER_HASH): Json {
  return record(inner, {
    hash: hashes.hashSignedTx(inner),
    meta: { TransactionResult: result, ParentBatchID: parent },
  })
}

describe('batch.retrieve', () => {
  const first = payment(SUBMITTER.classicAddress, 11)
  const second = payment(OTHER, 50)
  const third = payment(SUBMITTER.classicAddress, 12)
  const hashOf = (inner: Inner): string => hashes.hashSignedTx(inner)

  it('returns the outer Batch and every inner transaction, without a signer', async () => {
    const { ledger, requests } = readLedger({
      records: {
        [OUTER_HASH]: record(batchOf([first, second])),
        [hashOf(first)]: innerRecord(first, 'tesSUCCESS'),
        [hashOf(second)]: innerRecord(second, 'tesSUCCESS'),
      },
    })
    const client = await readOnlyClient(ledger)

    const result = await client.batch.retrieve({ hash: OUTER_HASH })

    expect(result).toEqual({
      batchID: OUTER_HASH,
      data: {
        outer: {
          hash: OUTER_HASH,
          account: SUBMITTER.classicAddress,
          mode: 'allOrNothing',
          result: 'tesSUCCESS',
          ledgerIndex: LEDGER_INDEX,
        },
        status: 'success',
        inner: [
          {
            hash: hashOf(first),
            transactionType: 'Payment',
            account: SUBMITTER.classicAddress,
            result: 'tesSUCCESS',
            applied: true,
          },
          {
            hash: hashOf(second),
            transactionType: 'Payment',
            account: OTHER,
            result: 'tesSUCCESS',
            applied: true,
          },
        ],
      },
    })
    // Inner transactions land in the outer Batch's ledger or not at all.
    expect(requests.slice(1)).toEqual([
      expect.objectContaining({
        transaction: hashOf(first),
        min_ledger: LEDGER_INDEX,
        max_ledger: LEDGER_INDEX,
      }),
      expect.objectContaining({ transaction: hashOf(second) }),
    ])
  })

  it('lists an inner transaction the mode left out as not applied', async () => {
    const { ledger } = readLedger({
      records: {
        [OUTER_HASH]: record(
          batchOf([first, second, third], {
            Flags: BatchFlags.tfUntilFailure,
          }),
        ),
        [hashOf(first)]: innerRecord(first, 'tesSUCCESS'),
        [hashOf(second)]: innerRecord(second, 'tecUNFUNDED_PAYMENT'),
      },
    })
    const client = await readOnlyClient(ledger)

    const { data } = await client.batch.retrieve({ hash: OUTER_HASH })

    expect(data?.outer.mode).toBe('untilFailure')
    expect(data?.status).toBe('partial')
    expect(data?.inner.map((step) => [step.result, step.applied])).toEqual([
      ['tesSUCCESS', true],
      ['tecUNFUNDED_PAYMENT', true],
      [BATCH_NOT_APPLIED, false],
    ])
  })

  it.each([
    [BatchFlags.tfAllOrNothing, 'allOrNothing'],
    [BatchFlags.tfOnlyOne, 'onlyOne'],
    [BatchFlags.tfUntilFailure, 'untilFailure'],
    [BatchFlags.tfIndependent, 'independent'],
  ])('reads flag %i as mode %s', async (flag, mode) => {
    const { ledger } = readLedger({
      records: {
        // Other flag bits the ledger may set must not confuse the mode.
        [OUTER_HASH]: record(batchOf([first, third], { Flags: flag + 1 })),
        [hashOf(first)]: innerRecord(first, 'tesSUCCESS'),
      },
    })
    const client = await readOnlyClient(ledger)

    const { data } = await client.batch.retrieve({ hash: OUTER_HASH })

    expect(data?.outer.mode).toBe(mode)
  })

  it('reports a Batch whose inner transactions all failed as failed', async () => {
    const { ledger } = readLedger({
      records: { [OUTER_HASH]: record(batchOf([first, second])) },
    })
    const client = await readOnlyClient(ledger)

    const { data } = await client.batch.retrieve({ hash: OUTER_HASH })

    expect(data?.outer.result).toBe('tesSUCCESS')
    expect(data?.status).toBe('failed')
  })

  it('does not credit an inner transaction another Batch applied', async () => {
    const { ledger } = readLedger({
      records: {
        [OUTER_HASH]: record(
          batchOf([first, third], { Flags: BatchFlags.tfIndependent }),
        ),
        [hashOf(first)]: innerRecord(first, 'tesSUCCESS', 'CD'.repeat(32)),
        [hashOf(third)]: innerRecord(third, 'tesSUCCESS'),
      },
    })
    const client = await readOnlyClient(ledger)

    const { data } = await client.batch.retrieve({ hash: OUTER_HASH })

    expect(data?.inner.map((step) => step.result)).toEqual([
      BATCH_NOT_APPLIED,
      'tesSUCCESS',
    ])
  })

  it('accepts a lowercase hash and reports it in the ledger’s form', async () => {
    const { ledger, requests } = readLedger({
      records: {
        [OUTER_HASH]: record(batchOf([first, third])),
        [hashOf(first)]: innerRecord(first, 'tesSUCCESS'),
        [hashOf(third)]: innerRecord(third, 'tesSUCCESS'),
      },
    })
    const client = await readOnlyClient(ledger)

    const result = await client.batch.retrieve({
      hash: OUTER_HASH.toLowerCase(),
    })

    expect(result.batchID).toBe(OUTER_HASH)
    expect(result.data?.status).toBe('success')
    expect(requests[0].transaction).toBe(OUTER_HASH)
  })

  it('reads a response in API version 1 form', async () => {
    const { ledger } = readLedger({
      records: {
        [OUTER_HASH]: {
          ...batchOf([first, third]),
          hash: OUTER_HASH,
          ledger_index: LEDGER_INDEX,
          meta: { TransactionResult: 'tesSUCCESS' },
          validated: true,
        },
        [hashOf(first)]: innerRecord(first, 'tesSUCCESS'),
        [hashOf(third)]: innerRecord(third, 'tesSUCCESS'),
      },
    })
    const client = await readOnlyClient(ledger)

    const { data } = await client.batch.retrieve({ hash: OUTER_HASH })

    expect(data?.outer.ledgerIndex).toBe(LEDGER_INDEX)
    expect(data?.status).toBe('success')
  })

  it('returns no data for a hash the ledger does not know', async () => {
    const { ledger, requests } = readLedger({})
    const client = await readOnlyClient(ledger)

    await expect(client.batch.retrieve({ hash: OUTER_HASH })).resolves.toEqual({
      batchID: OUTER_HASH,
      data: undefined,
    })
    expect(requests).toHaveLength(1)
  })

  it('returns no data for a Batch that is not validated yet', async () => {
    const { ledger } = readLedger({
      records: {
        [OUTER_HASH]: record(batchOf([first, third]), { validated: false }),
      },
    })
    const client = await readOnlyClient(ledger)

    const { data } = await client.batch.retrieve({ hash: OUTER_HASH })

    expect(data).toBeUndefined()
  })

  it('refuses a hash that names another kind of transaction', async () => {
    const { ledger } = readLedger({
      records: { [OUTER_HASH]: record(first) },
    })
    const client = await readOnlyClient(ledger)

    const error = await failureOf(client.batch.retrieve({ hash: OUTER_HASH }))

    expect(error).toBeInstanceOf(SimpleXRPLError)
    expect((error as Error).message).toMatch(/returned a Payment/u)
  })

  it('refuses a Batch that carries an inner transaction it cannot encode', async () => {
    const unknownType = {
      ...payment(SUBMITTER.classicAddress, 11),
      TransactionType: 'SomeFutureTransaction',
    } as unknown as Inner
    const { ledger, requests } = readLedger({
      records: { [OUTER_HASH]: record(batchOf([first, unknownType])) },
    })
    const client = await readOnlyClient(ledger)

    const error = await failureOf(client.batch.retrieve({ hash: OUTER_HASH }))

    expect(error).toBeInstanceOf(SimpleXRPLError)
    expect((error as Error).message).toMatch(
      /inner transaction this version cannot encode/u,
    )
    expect((error as Error).cause).toBeInstanceOf(Error)
    // Nothing is looked up for a Batch whose inner hashes cannot be worked out.
    expect(requests).toHaveLength(1)
  })

  it.each(['', 'not-a-hash', 'AB'.repeat(31)])(
    'refuses %p before asking the ledger',
    async (hash) => {
      const { ledger, requests } = readLedger({})
      const client = await readOnlyClient(ledger)

      await expect(client.batch.retrieve({ hash })).rejects.toThrow(
        /64 hexadecimal characters/u,
      )
      expect(requests).toHaveLength(0)
    },
  )

  it('passes on a ledger failure instead of reporting the Batch as absent', async () => {
    const { ledger } = readLedger({
      records: { [OUTER_HASH]: new Error('socket closed') },
    })
    const client = await readOnlyClient(ledger)

    await expect(client.batch.retrieve({ hash: OUTER_HASH })).rejects.toThrow(
      'socket closed',
    )
  })

  it('says so when an inner transaction’s result cannot be read', async () => {
    jest.useFakeTimers()
    try {
      const { ledger } = readLedger({
        records: {
          [OUTER_HASH]: record(batchOf([first, third])),
          [hashOf(first)]: new Error('socket closed'),
        },
      })
      const client = await readOnlyClient(ledger)

      const settled = failureOf(client.batch.retrieve({ hash: OUTER_HASH }))
      await jest.advanceTimersByTimeAsync(10_000)
      const error = await settled

      expect(error).toBeInstanceOf(BatchOutcomeUnknownError)
      expect((error as BatchOutcomeUnknownError).txHash).toBe(OUTER_HASH)
      // A reader may not be the submitter: the message must not assume it.
      expect((error as Error).message).toMatch(/^The Batch is validated/u)
      expect((error as Error).message).toMatch(/If you submitted it/u)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('account.listBatches', () => {
  /**
   * An `account_tx` entry for a Batch `SUBMITTER` submitted. Entry `index`
   * sits in ledger `9000 - index`, so a higher index is an older Batch.
   *
   * @param index - A number that makes the hash and ledger index unique.
   * @param overrides - Outer fields to add or replace.
   * @returns The entry.
   */
  function batchEntry(index: number, overrides: Json = {}): Json {
    return record(
      batchOf(
        [
          payment(SUBMITTER.classicAddress, 11),
          payment(SUBMITTER.classicAddress, 12),
        ],
        overrides,
      ),
      { hash: hashAt(index), ledger_index: 9000 - index },
    )
  }

  /**
   * An `account_tx` entry for a transaction that is not a Batch.
   *
   * @param index - A number that makes the hash and ledger index unique.
   * @returns The entry.
   */
  function otherEntry(index: number): Json {
    return record(payment(SUBMITTER.classicAddress, index), {
      hash: hashAt(index),
      ledger_index: 9000 - index,
    })
  }

  /**
   * The hash the entries above give transaction `index`.
   *
   * @param index - The entry's index.
   * @returns The hash.
   */
  function hashAt(index: number): string {
    return index.toString(16).toUpperCase().padStart(64, '0')
  }

  it('lists the Batches the account submitted, newest first', async () => {
    const inner = payment(SUBMITTER.classicAddress, 11)
    const { ledger, requests } = readLedger({
      history: [
        batchEntry(1, { Flags: BatchFlags.tfIndependent }),
        // An inner transaction of that Batch: in the history, not a Batch.
        innerRecord(inner, 'tesSUCCESS'),
        // Someone else's Batch that carried one of this account's payments.
        batchEntry(2, { Account: OTHER }),
        // Not in a validated ledger yet.
        { ...batchEntry(3), validated: false },
        batchEntry(4),
      ],
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches()

    expect(result).toEqual({
      batches: [hashAt(1), hashAt(4)],
      data: [
        {
          hash: hashAt(1),
          mode: 'independent',
          result: 'tesSUCCESS',
          ledgerIndex: 8999,
          innerCount: 2,
        },
        {
          hash: hashAt(4),
          mode: 'allOrNothing',
          result: 'tesSUCCESS',
          ledgerIndex: 8996,
          innerCount: 2,
        },
      ],
      hasMore: false,
    })
    expect(requests).toEqual([
      {
        command: 'account_tx',
        account: SUBMITTER.classicAddress,
        ledger_index_min: -1,
        ledger_index_max: -1,
        forward: false,
        limit: 200,
      },
    ])
  })

  it('reads another account’s Batches without a signer', async () => {
    const { ledger, requests } = readLedger({ history: [batchEntry(1)] })
    const client = await readOnlyClient(ledger)

    const result = await client.account.listBatches({
      account: SUBMITTER.classicAddress,
    })

    expect(result.batches).toEqual([hashAt(1)])
    expect(requests[0].account).toBe(SUBMITTER.classicAddress)
  })

  it('needs an account when there is no signer to default to', async () => {
    const { ledger } = readLedger({})
    const client = await readOnlyClient(ledger)

    await expect(client.account.listBatches()).rejects.toThrow(SimpleXRPLError)
  })

  it('reads on through the history until it has enough', async () => {
    const { ledger, requests } = readLedger({
      history: [batchEntry(1), otherEntry(2), otherEntry(3), batchEntry(4)],
      pageSize: 2,
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches()

    expect(result.batches).toEqual([hashAt(1), hashAt(4)])
    expect(result.hasMore).toBe(false)
    expect(result.cursor).toBeUndefined()
    expect(requests).toEqual([
      expect.not.objectContaining({ marker: expect.anything() }),
      expect.objectContaining({ marker: { offset: 2 } }),
    ])
  })

  it('stops at `limit` and hands out a cursor to the last Batch it returned', async () => {
    const { ledger, requests } = readLedger({
      history: [batchEntry(1), batchEntry(2), batchEntry(3)],
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches({ limit: 2 })

    expect(result.batches).toEqual([hashAt(1), hashAt(2)])
    expect(result.hasMore).toBe(true)
    expect(result.cursor).toBe(`8998:${hashAt(2)}`)
    expect(requests).toHaveLength(1)
  })

  it('has no cursor when the last Batch it returned ends the history', async () => {
    const { ledger } = readLedger({ history: [batchEntry(1), batchEntry(2)] })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches({ limit: 2 })

    expect(result.batches).toEqual([hashAt(1), hashAt(2)])
    expect(result.hasMore).toBe(false)
    expect(result.cursor).toBeUndefined()
  })

  it('continues from a cursor, starting at the cursor’s ledger', async () => {
    const { ledger, requests } = readLedger({
      history: [batchEntry(1), batchEntry(2), batchEntry(3), batchEntry(4)],
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches({
      limit: 2,
      cursor: `8998:${hashAt(2)}`,
    })

    expect(result.batches).toEqual([hashAt(3), hashAt(4)])
    expect(result.hasMore).toBe(false)
    // The cursor's ledger is validated, so what it holds never changes.
    expect(requests[0]).toMatchObject({ ledger_index_max: 8998 })
  })

  it('skips what it already returned from the cursor’s own ledger', async () => {
    // Three Batches in one ledger, the cursor on the middle one.
    const sameLedger = (index: number): Json => ({
      ...batchEntry(index),
      ledger_index: 8990,
    })
    const { ledger } = readLedger({
      history: [sameLedger(1), sameLedger(2), sameLedger(3), batchEntry(20)],
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches({
      cursor: `8990:${hashAt(2)}`,
    })

    expect(result.batches).toEqual([hashAt(3), hashAt(20)])
  })

  it('skips what it already returned when a page ends inside the cursor’s ledger', async () => {
    // Four Batches in one ledger, read two entries per request, with the
    // cursor on the third: the skipping has to carry over to the second page.
    const sameLedger = (index: number): Json => ({
      ...batchEntry(index),
      ledger_index: 8990,
    })
    const { ledger, requests } = readLedger({
      history: [
        sameLedger(1),
        sameLedger(2),
        sameLedger(3),
        sameLedger(4),
        batchEntry(20),
      ],
      pageSize: 2,
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches({
      cursor: `8990:${hashAt(3)}`,
    })

    expect(result.batches).toEqual([hashAt(4), hashAt(20)])
    expect(result.hasMore).toBe(false)
    expect(requests).toHaveLength(3)
  })

  it('stops asking for pages once it has `limit` Batches', async () => {
    const { ledger, requests } = readLedger({
      history: [
        batchEntry(1),
        otherEntry(2),
        batchEntry(3),
        otherEntry(4),
        otherEntry(5),
        batchEntry(6),
        otherEntry(7),
        otherEntry(8),
      ],
      pageSize: 2,
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches({ limit: 2 })

    expect(result.batches).toEqual([hashAt(1), hashAt(3)])
    // The second page gave it the second Batch; the last two are never read.
    expect(requests).toHaveLength(2)
    expect(result.hasMore).toBe(true)
    expect(result.cursor).toBe(`8997:${hashAt(3)}`)
  })

  it('walks the whole history, one cursor at a time, without repeats', async () => {
    const history = [
      batchEntry(1),
      otherEntry(2),
      batchEntry(3),
      { ...batchEntry(4), ledger_index: 8997 },
      otherEntry(5),
      batchEntry(6),
    ]
    const { ledger } = readLedger({ history, pageSize: 2 })
    const client = await signerClient(ledger)

    const seen: string[] = []
    let page = await client.account.listBatches({ limit: 1 })
    seen.push(...page.batches)
    while (page.cursor !== undefined) {
      // eslint-disable-next-line no-await-in-loop -- each call needs the previous cursor
      page = await client.account.listBatches({ limit: 1, cursor: page.cursor })
      seen.push(...page.batches)
    }

    expect(seen).toEqual([hashAt(1), hashAt(3), hashAt(4), hashAt(6)])
  })

  it('keeps reading a busy account until it reaches the start of its history', async () => {
    const { ledger, requests } = readLedger({
      history: [
        batchEntry(1),
        otherEntry(2),
        otherEntry(3),
        otherEntry(4),
        otherEntry(5),
        otherEntry(6),
        batchEntry(7),
        otherEntry(8),
      ],
      pageSize: 1,
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches()

    expect(result.batches).toEqual([hashAt(1), hashAt(7)])
    expect(result.hasMore).toBe(false)
    expect(result.cursor).toBeUndefined()
    expect(requests).toHaveLength(8)
  })

  it('reads entries in API version 1 form', async () => {
    const entry = batchEntry(1)
    const { ledger } = readLedger({
      history: [
        {
          tx: {
            ...(entry.tx_json as Json),
            hash: entry.hash,
            ledger_index: entry.ledger_index,
          },
          meta: entry.meta,
          validated: true,
        },
        batchEntry(2),
      ],
    })
    const client = await signerClient(ledger)

    const result = await client.account.listBatches({ limit: 1 })

    expect(result.data).toEqual([
      {
        hash: hashAt(1),
        mode: 'allOrNothing',
        result: 'tesSUCCESS',
        ledgerIndex: 8999,
        innerCount: 2,
      },
    ])
    expect(result.cursor).toBe(`8999:${hashAt(1)}`)
  })

  it.each([
    ['in an older ledger than the account’s next transaction', 8995],
    ['in a ledger older than the account’s whole history', 100],
  ])(
    'refuses a cursor from another account’s history: %s',
    async (_name, ledgerIndex) => {
      // The cursor names a transaction this account's history does not hold,
      // so there is no telling which of that ledger's Batches came before it.
      const { ledger } = readLedger({
        history: [batchEntry(1), batchEntry(2), batchEntry(8), batchEntry(9)],
      })
      const client = await signerClient(ledger)

      const error = await failureOf(
        client.account.listBatches({
          cursor: `${ledgerIndex}:${'F'.repeat(64)}`,
        }),
      )

      expect(error).toBeInstanceOf(SimpleXRPLError)
      expect((error as Error).message).toMatch(/for the same account/u)
    },
  )

  it.each(['lgrIdxsInvalid', 'invalidLgrRange', 'lgrIdxMalformed'])(
    'says the server does not hold the cursor’s ledger when it answers %s',
    async (code) => {
      const refused = Object.assign(new Error(code), { data: { error: code } })
      const { ledger } = readLedger({ historyFailure: refused })
      const client = await signerClient(ledger)

      const error = await failureOf(
        client.account.listBatches({ cursor: `100:${hashAt(2)}` }),
      )

      expect(error).toBeInstanceOf(SimpleXRPLError)
      expect((error as Error).message).toMatch(
        /server does not hold ledger 100/u,
      )
      expect((error as Error).cause).toBe(refused)
    },
  )

  it('passes on any other history failure as it is', async () => {
    const failure = Object.assign(new Error('slowDown'), {
      data: { error: 'slowDown' },
    })
    const { ledger } = readLedger({ historyFailure: failure })
    const client = await signerClient(ledger)

    await expect(
      client.account.listBatches({ cursor: `100:${hashAt(2)}` }),
    ).rejects.toBe(failure)
    // Without a cursor the range is the server's own, so nothing is reworded.
    const rangeError = Object.assign(new Error('x'), {
      data: { error: 'lgrIdxMalformed' },
    })
    const client2 = await signerClient(
      readLedger({ historyFailure: rangeError }).ledger,
    )
    await expect(client2.account.listBatches()).rejects.toBe(rangeError)
  })

  it.each([0, -1, 1.5, Number.NaN])('refuses a limit of %p', async (limit) => {
    const { ledger, requests } = readLedger({})
    const client = await signerClient(ledger)

    await expect(client.account.listBatches({ limit })).rejects.toThrow(
      /positive whole number/u,
    )
    expect(requests).toHaveLength(0)
  })

  it.each([
    '',
    'next',
    `x:${'A'.repeat(64)}`,
    '8998:ABC',
    // A ledger index is a 32-bit number; a larger one never gets an answer.
    `4294967296:${'A'.repeat(64)}`,
    `99999999999:${'A'.repeat(64)}`,
  ])('refuses %p as a cursor', async (cursor) => {
    const { ledger, requests } = readLedger({})
    const client = await signerClient(ledger)

    await expect(client.account.listBatches({ cursor })).rejects.toThrow(
      /returned by an earlier `listBatches` call/u,
    )
    expect(requests).toHaveLength(0)
  })
})

import { Wallet, hashes } from 'xrpl'
import type { Batch } from 'xrpl'

import { readLandedBatch } from '../../../src/batch/results.js'
import {
  BatchFailedError,
  BatchMismatchError,
  BatchOutcomeUnknownError,
  LocalSigner,
  SignerCapabilityError,
  SimpleXRPL,
} from '../../../src/index.js'
import type {
  BatchSubmitRequest,
  Custodian,
  LedgerPort,
  LedgerRequest,
  SimpleXRPLClient,
  SubmissionResult,
} from '../../../src/index.js'

import { batchLedger, failureOf, txnNotFound } from './batch-fixture.js'

const OUTER_HASH = 'C'.repeat(64)

/** The address every custodian reference resolves to in these tests. */
const REFERENCED = Wallet.generate().classicAddress
const LEDGER_INDEX = 700
const NOT_IMPLEMENTED = async (): Promise<never> => {
  throw new Error('not implemented')
}

/**
 * Give a Batch the sequence numbers a backend would have chosen for it.
 *
 * @param batch - The Batch as it was handed to the signer.
 * @returns The Batch as the ledger recorded it.
 */
function land(batch: Batch): Batch {
  return {
    ...batch,
    Sequence: 20,
    Fee: '40',
    SigningPubKey: 'ED00',
    TxnSignature: 'AA',
    RawTransactions: batch.RawTransactions.map((raw, index) => ({
      RawTransaction: {
        ...raw.RawTransaction,
        Sequence: 21 + index,
        Fee: '0',
        SigningPubKey: '',
      },
    })),
  }
}

/** A signer that builds and submits a Batch itself. */
interface BatchingSigner extends Custodian {
  readonly requests: BatchSubmitRequest[]

  /** Changes the Batch the ledger reports, to stand in for a different one. */
  tamper?: (landed: Batch) => Batch

  /** The Batch the ledger recorded for the last request. */
  landed: () => Batch
}

/**
 * A stand-in for a backend with `submitBatch`.
 *
 * @param address - The account it holds.
 * @param result - Fields to replace in the result it returns.
 * @returns The signer.
 */
function batchingSigner(
  address: string,
  result: Partial<SubmissionResult> = {},
): BatchingSigner {
  const requests: BatchSubmitRequest[] = []
  const signer: BatchingSigner = {
    kind: 'ripple-custody',
    primary: { address },
    requests,
    landed() {
      const landed = land(requests[requests.length - 1].batch)
      return signer.tamper?.(landed) ?? landed
    },
    listAccounts: async () => [{ address, signer }],
    capabilities: () => ({ nativeOps: new Set(), allowRaw: false }),
    sign: NOT_IMPLEMENTED,
    submitAndWait: NOT_IMPLEMENTED,
    submitAsync: NOT_IMPLEMENTED,
    // Every reference resolves to the same address; `tagged` carries a tag.
    resolveParty: async (ref) => ({
      address: REFERENCED,
      destinationTag:
        'endpointId' in ref && ref.endpointId === 'tagged' ? 4242 : undefined,
    }),
    async submitBatch(request): Promise<SubmissionResult> {
      requests.push(request)
      return {
        source: 'custody',
        response: {},
        intent: undefined,
        intentId: 'intent-1',
        txHash: OUTER_HASH,
        ...result,
      } as SubmissionResult
    },
  }
  return signer
}

/**
 * A ledger that knows the Batch a signer landed: it serves the outer
 * transaction by hash, and each inner transaction's result.
 *
 * @param signer - The signer whose Batch landed.
 * @param innerResults - Each inner result; `undefined` means not applied.
 * @returns The ledger and the requests it received.
 */
function landedLedger(
  signer: BatchingSigner,
  innerResults?: ReadonlyArray<string | undefined>,
): { ledger: LedgerPort; requests: LedgerRequest[] } {
  const base = batchLedger()
  const requests: LedgerRequest[] = []
  const ledger: LedgerPort = {
    ...base,
    async request<T>(req: LedgerRequest): Promise<T> {
      requests.push(req)
      if (req.command !== 'tx') {
        return base.request<T>(req)
      }
      const landed = signer.landed()
      if (req.transaction === OUTER_HASH) {
        return {
          result: {
            validated: true,
            hash: OUTER_HASH,
            ledger_index: LEDGER_INDEX,
            tx_json: landed,
            meta: { TransactionResult: 'tesSUCCESS' },
          },
        } as unknown as T
      }
      const index = landed.RawTransactions.map((raw) =>
        hashes.hashSignedTx(raw.RawTransaction),
      ).indexOf(String(req.transaction))
      const result =
        innerResults === undefined ? 'tesSUCCESS' : innerResults[index]
      if (result === undefined) {
        throw txnNotFound(true)
      }
      return {
        result: {
          validated: true,
          meta: { TransactionResult: result, ParentBatchID: OUTER_HASH },
        },
      } as unknown as T
    },
  }
  return { ledger, requests }
}

/** A client whose primary account is held by a signer with `submitBatch`. */
interface Fixture {
  readonly client: SimpleXRPLClient
  readonly signer: BatchingSigner
  readonly submitter: string
  readonly other: Wallet
  readonly ledger: LedgerPort & { autofill: jest.Mock }
  readonly requests: LedgerRequest[]
}

/**
 * Build the fixture.
 *
 * @param options - The inner results and result overrides.
 * @param options.innerResults - Each inner transaction's result.
 * @param options.result - Fields to replace in the signer's result.
 * @param options.extraSigner - A second signer, instead of a local wallet.
 * @returns The fixture.
 */
async function fixture(
  options: {
    innerResults?: ReadonlyArray<string | undefined>
    result?: Partial<SubmissionResult>
    extraSigner?: (address: string) => Custodian
  } = {},
): Promise<Fixture> {
  const submitter = Wallet.generate().classicAddress
  const other = Wallet.generate()
  const signer = batchingSigner(submitter, options.result)
  const { ledger, requests } = landedLedger(signer, options.innerResults)
  const spied = { ...ledger, autofill: jest.fn(ledger.autofill) }
  const client = await SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    signers: [
      signer,
      options.extraSigner?.(other.classicAddress) ??
        LocalSigner.fromSeed(other.seed as string),
    ],
    ledger: spied,
  })
  return { client, signer, submitter, other, ledger: spied, requests }
}

const DESTINATION = Wallet.generate().classicAddress

describe('batch.submit from a signer that submits the Batch itself', () => {
  it('hands over the Batch as described and reads the inner results from what landed', async () => {
    const { client, signer, submitter, ledger } = await fixture()

    const result = await client.batch.submit(
      'allOrNothing',
      (op) => [
        op.xrp.transfer({ to: DESTINATION, amount: '1' }),
        op.xrp.transfer({ to: DESTINATION, amount: '2' }),
      ],
      { idempotencyKey: 'key-1' },
    )

    // The signer got the Batch before any sequence number was assigned.
    expect(signer.requests).toHaveLength(1)
    const [request] = signer.requests
    expect(request.batch.Account).toBe(submitter)
    expect(request.batch.Sequence).toBeUndefined()
    expect(request.batch.RawTransactions).toHaveLength(2)
    expect(
      request.batch.RawTransactions[0].RawTransaction.Sequence,
    ).toBeUndefined()
    expect(request.cosigners).toEqual([])
    expect(request.context.account.address).toBe(submitter)
    expect(request.context.idempotencyKey).toBe('key-1')
    expect(ledger.autofill).not.toHaveBeenCalled()

    // The steps carry the hashes of the inner transactions the ledger recorded.
    const landed = signer.landed()
    expect(result.txHash).toBe(OUTER_HASH)
    expect(result.intentId).toBe('intent-1')
    expect(result.idempotencyKey).toBe('key-1')
    expect(result.intent.status).toBe('success')
    expect(result.intent.steps).toEqual(
      landed.RawTransactions.map((raw) => ({
        hash: hashes.hashSignedTx(raw.RawTransaction),
        transactionType: 'Payment',
        account: submitter,
        result: 'tesSUCCESS',
        applied: true,
      })),
    )
  })

  it('pins the inner lookups to the ledger the Batch landed in', async () => {
    const { client, requests } = await fixture()

    await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: DESTINATION, amount: '1' }),
      op.xrp.transfer({ to: DESTINATION, amount: '2' }),
    ])

    const lookups = requests.filter(
      (req) => req.command === 'tx' && req.transaction !== OUTER_HASH,
    )
    expect(lookups).toHaveLength(2)
    for (const lookup of lookups) {
      expect(lookup.min_ledger).toBe(LEDGER_INDEX)
      expect(lookup.max_ledger).toBe(LEDGER_INDEX)
    }
  })

  it('passes the other accounts as co-signers', async () => {
    const { client, signer, other } = await fixture()

    await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: DESTINATION, amount: '1' }),
      op.xrp.transfer(
        { to: DESTINATION, amount: '2' },
        { from: other.classicAddress },
      ),
    ])

    expect(
      signer.requests[0].cosigners.map((cosigner) => cosigner.address),
    ).toEqual([other.classicAddress])
  })

  it('hands over the reference behind each operation’s address, by position', async () => {
    const { client, signer } = await fixture()

    await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: DESTINATION, amount: '1' }),
      op.xrp.transfer({ to: { endpointId: 'tagged' }, amount: '2' }),
      op.xrp.transfer({ to: { accountId: 'account-1' }, amount: '3' }),
    ])

    const [request] = signer.requests
    expect(request.partyRefs).toStrictEqual([
      undefined,
      {
        Destination: { ref: { endpointId: 'tagged' }, address: REFERENCED },
      },
      {
        Destination: { ref: { accountId: 'account-1' }, address: REFERENCED },
      },
    ])
    // The Batch itself is described with the resolved address and tag.
    expect(
      request.batch.RawTransactions.map((raw) => raw.RawTransaction),
    ).toMatchObject([
      { Destination: DESTINATION },
      { Destination: REFERENCED, DestinationTag: 4242 },
      { Destination: REFERENCED },
    ])
  })

  it('keeps a reference another custodian resolved to itself', async () => {
    const { client, signer, other } = await fixture({
      // The accounts it lists point back at it, so it is extended in place.
      extraSigner: (address) =>
        Object.assign(batchingSigner(address), { signBatch: NOT_IMPLEMENTED }),
    })

    await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: { endpointId: 'plain' }, amount: '1' }),
      op.xrp.transfer(
        { to: { endpointId: 'plain' }, amount: '2' },
        { from: other.classicAddress },
      ),
    ])

    const [request] = signer.requests
    // Both operations were built with the resolved address, but only the
    // submitter's own custodian can name its reference in the Batch.
    expect(request.partyRefs).toStrictEqual([
      { Destination: { ref: { endpointId: 'plain' }, address: REFERENCED } },
      undefined,
    ])
    expect(request.batch.RawTransactions[1].RawTransaction).toMatchObject({
      Account: other.classicAddress,
      Destination: REFERENCED,
    })
  })

  it('refuses, before handing anything over, when a co-signer cannot co-sign', async () => {
    const { client, signer, other } = await fixture({
      extraSigner(address) {
        const { submitBatch: _omitted, ...rest } = batchingSigner(address)
        return rest
      },
    })

    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: DESTINATION, amount: '1' }),
        op.xrp.transfer(
          { to: DESTINATION, amount: '2' },
          { from: other.classicAddress },
        ),
      ]),
    ).rejects.toThrow(SignerCapabilityError)
    expect(signer.requests).toHaveLength(0)
  })

  it.each([
    [
      'an inner transaction differs',
      (landed: Batch): Batch => ({
        ...landed,
        RawTransactions: [
          landed.RawTransactions[0],
          {
            RawTransaction: {
              ...landed.RawTransactions[1].RawTransaction,
              Amount: '999',
            } as Batch['RawTransactions'][number]['RawTransaction'],
          },
        ],
      }),
      /inner transaction 2 differs/u,
    ],
    [
      'the mode differs',
      (landed: Batch): Batch => ({ ...landed, Flags: 0x00080000 }),
      /mode differs/u,
    ],
    [
      'an inner transaction is missing',
      (landed: Batch): Batch => ({
        ...landed,
        RawTransactions: landed.RawTransactions.slice(0, 1),
      }),
      /has 1 inner transactions/u,
    ],
    [
      'another account submitted it',
      (landed: Batch): Batch => ({ ...landed, Account: DESTINATION }),
      /submitted by/u,
    ],
  ])(
    'refuses to report a landed Batch as the outcome when %s',
    async (_case, tamper, message) => {
      const { client, signer } = await fixture()
      signer.tamper = tamper

      const failure = await failureOf(
        client.batch.submit('allOrNothing', (op) => [
          op.xrp.transfer({ to: DESTINATION, amount: '1' }),
          op.xrp.transfer({ to: DESTINATION, amount: '2' }),
        ]),
      )

      expect(failure).toBeInstanceOf(BatchMismatchError)
      expect((failure as BatchMismatchError).txHash).toBe(OUTER_HASH)
      expect((failure as Error).message).toMatch(message)
    },
  )

  it('reports a partial outcome from the inner results', async () => {
    const { client } = await fixture({
      innerResults: ['tesSUCCESS', undefined],
    })

    const result = await client.batch.submit('independent', (op) => [
      op.xrp.transfer({ to: DESTINATION, amount: '1' }),
      op.xrp.transfer({ to: DESTINATION, amount: '2' }),
    ])

    expect(result.intent.status).toBe('partial')
    expect(result.intent.steps.map((step) => step.applied)).toEqual([
      true,
      false,
    ])
  })

  it('throws BatchFailedError when no inner transaction succeeded', async () => {
    const { client } = await fixture({
      innerResults: ['tecUNFUNDED_PAYMENT', undefined],
    })

    const failure = await failureOf(
      client.batch.submit('untilFailure', (op) => [
        op.xrp.transfer({ to: DESTINATION, amount: '1' }),
        op.xrp.transfer({ to: DESTINATION, amount: '2' }),
      ]),
    )

    expect(failure).toBeInstanceOf(BatchFailedError)
    expect((failure as BatchFailedError).txHash).toBe(OUTER_HASH)
  })

  it('throws BatchOutcomeUnknownError when the signer reports no transaction hash', async () => {
    const { client } = await fixture({ result: { txHash: undefined } })

    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: DESTINATION, amount: '1' }),
        op.xrp.transfer({ to: DESTINATION, amount: '2' }),
      ]),
    ).rejects.toThrow(BatchOutcomeUnknownError)
  })
})

describe('readLandedBatch', () => {
  const account = Wallet.generate().classicAddress
  const landed = land({
    TransactionType: 'Batch',
    Account: account,
    Flags: 0x00010000,
    RawTransactions: [
      {
        RawTransaction: {
          TransactionType: 'Payment',
          Account: account,
          Destination: DESTINATION,
          Amount: '1',
          Flags: 0x40000000,
        },
      },
    ],
  })

  /**
   * A ledger answering every request with the given responses, in turn.
   *
   * @param responses - A response body, or an error to throw, per call.
   * @returns The ledger and its call count.
   */
  function scripted(responses: readonly unknown[]): {
    ledger: LedgerPort
    calls: () => number
  } {
    let calls = 0
    const ledger = {
      async request<T>(): Promise<T> {
        const response = responses[Math.min(calls, responses.length - 1)]
        calls += 1
        if (response instanceof Error) {
          throw response
        }
        return response as T
      },
    } as unknown as LedgerPort
    return { ledger, calls: () => calls }
  }

  it('reads a response that carries the transaction at the top level', async () => {
    const { ledger } = scripted([
      { result: { ...landed, validated: true, ledger_index: 9 } },
    ])

    const read = await readLandedBatch({ ledger, txHash: OUTER_HASH })

    expect(read.ledgerIndex).toBe(9)
    expect(read.hashes).toEqual([
      hashes.hashSignedTx(landed.RawTransactions[0].RawTransaction),
    ])
  })

  it('waits for the transaction to be validated and queryable', async () => {
    const { ledger, calls } = scripted([
      txnNotFound(undefined),
      { result: { validated: false, tx_json: landed } },
      { result: { validated: true, tx_json: landed } },
    ])

    const read = await readLandedBatch({
      ledger,
      txHash: OUTER_HASH,
      retryDelayMs: 0,
    })

    expect(calls()).toBe(3)
    expect(read.batch.RawTransactions).toHaveLength(1)
    expect(read.ledgerIndex).toBeUndefined()
  })

  it('gives up with BatchOutcomeUnknownError, keeping the last failure as the cause', async () => {
    const boom = new Error('socket closed')
    const { ledger } = scripted([boom])

    const failure = await failureOf(
      readLandedBatch({ ledger, txHash: OUTER_HASH, retryDelayMs: 0 }),
    )

    expect(failure).toBeInstanceOf(BatchOutcomeUnknownError)
    expect((failure as BatchOutcomeUnknownError).txHash).toBe(OUTER_HASH)
    expect((failure as Error).cause).toBe(boom)
  })

  it('does not accept a transaction that is not a Batch', async () => {
    const { ledger } = scripted([
      { result: { validated: true, tx_json: { TransactionType: 'Payment' } } },
    ])

    await expect(
      readLandedBatch({ ledger, txHash: OUTER_HASH, retryDelayMs: 0 }),
    ).rejects.toThrow(BatchOutcomeUnknownError)
  })
})

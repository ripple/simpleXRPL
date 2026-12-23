import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { BatchFlags, GlobalFlags, Wallet } from 'xrpl'
import type { Batch, Transaction } from 'xrpl'

import { RippleCustody } from '../../../src/custodians/ripple/ripple-custody.js'
import type {
  HttpRequest,
  HttpResponse,
} from '../../../src/custodians/ripple/transport/http-port.js'
import type {
  Account,
  BatchRequestOperation,
  BatchSubmitRequest,
  ConfidentialOperation,
} from '../../../src/domain/index.js'
import {
  IntentValidationError,
  SignerCapabilityError,
  SimpleXRPLError,
  UnsupportedInVersionError,
} from '../../../src/errors.js'
import type { LedgerPort, LedgerRequest } from '../../../src/index.js'
import { failureOf } from '../batch/batch-fixture.js'
import { makeJwt } from '../custody-auth/test-utils.js'
import {
  accountsBody,
  addressesBody,
  ledgersBody,
} from '../custody-discovery/test-utils.js'

import {
  AUTHOR_USER_ID,
  DOMAIN_ID,
  FakeHttpPort,
  SIGNING_KEY,
  fakeLedger,
  intentBody,
  meBody,
  ok,
  status,
} from './test-utils.js'

const SUBMITTER = Wallet.generate().classicAddress
const SUBMITTER_ID = 'acc-1'
const OTHER = Wallet.generate().classicAddress
const OTHER_ID = 'acc-2'
const DESTINATION = Wallet.generate().classicAddress
const TOKEN = '00000001'.padEnd(48, 'A')
const INTENT_ID = '0199aaaa-0000-7000-8000-000000000001'
const OUTER_HASH = 'B'.repeat(64)
const TICKET_HASH = 'C'.repeat(64)
const OUTER_SEQUENCE = 10
const CREATED_TICKET = 41
const CURRENT_LEDGER = 900
const COMPUTE_PATH =
  '/v1/domains/{domainId}/accounts/{accountId}/parameters-compute'

// A pre-release spec that has the Batch and proof-compute operations.
const SPEC = JSON.parse(
  readFileSync(
    join(process.cwd(), 'openapi', 'custody', 'devbox', 'cmpt', 'public.json'),
    'utf8',
  ),
) as { paths: Record<string, unknown> }

/** The proof fields Custody computes for a transfer, as its API returns them. */
const COMPUTED = {
  type: 'Send',
  senderEncryptedAmount: 'aa01',
  destinationEncryptedAmount: 'aa02',
  issuerEncryptedAmount: 'aa03',
  auditorEncryptedAmount: null,
  balanceCommitment: 'aa04',
  amountCommitment: 'aa05',
  zkProof: 'aa06',
  senderEncryptedBalance: 'aa07',
  senderEncryptedBalanceVersion: 4,
}

type Inner = Batch['RawTransactions'][number]['RawTransaction']

/**
 * An inner XRP payment, flagged the way `batch.submit` flags it.
 *
 * @param account - The paying account.
 * @returns The inner transaction.
 */
function payment(account: string): Inner {
  return {
    TransactionType: 'Payment',
    Account: account,
    Destination: DESTINATION,
    Amount: '1000',
    Flags: GlobalFlags.tfInnerBatchTxn,
  }
}

/**
 * A confidential transfer as `batch.submit` leaves it for the signer.
 *
 * @param account - The sending account.
 * @param ticketSequence - The caller's ticket, if any.
 * @returns The operation.
 */
function transfer(
  account: string,
  ticketSequence?: number,
): BatchRequestOperation {
  const signerBuilt: ConfidentialOperation = {
    operation: 'send',
    account,
    destination: DESTINATION,
    amount: BigInt(300),
    mptIssuanceID: TOKEN,
  }
  return ticketSequence === undefined
    ? { signerBuilt }
    : { signerBuilt, ticketSequence }
}

/** What a test can change about the fake Custody instance. */
interface Routes {
  spec?: unknown

  /** Whether the Batch intent already exists before it is proposed. */
  batchIntentExists?: boolean

  /** The status responses of the proof computation, in order; the last repeats. */
  compute?: unknown[]

  /** The response to the dry-run of the Batch. */
  dryRun?: HttpResponse
}

/** The requests a test asserts on. */
interface Recorded {
  readonly computes: Array<{ url: string; body: Record<string, unknown> }>
  readonly intents: Array<Record<string, unknown>>

  /** The URL of each status request for the proof computation. */
  readonly computePolls: string[]
}

/**
 * Build the fake Custody transport.
 *
 * @param routes - Per-test overrides.
 * @param recorded - Receives the requests.
 * @returns The transport.
 */
function buildHttp(routes: Routes, recorded: Recorded): FakeHttpPort {
  let batchIntentPosted = routes.batchIntentExists ?? false
  const statuses = routes.compute ?? [
    { id: 'compute-1', status: 'Completed', cryptographicFields: COMPUTED },
  ]
  const parse = (request: HttpRequest): Record<string, unknown> =>
    JSON.parse(request.body ?? '{}') as Record<string, unknown>
  // eslint-disable-next-line complexity -- a flat routing table
  return new FakeHttpPort((request: HttpRequest): HttpResponse => {
    const { url, method } = request
    if (url.includes('auth.example.com')) {
      return ok({ access_token: makeJwt({ exp: 9_999_999_999 }) })
    }
    if (url.includes('/api/OpenAPI')) {
      return ok(routes.spec ?? SPEC)
    }
    if (url.endsWith('/v1/me')) {
      return ok(meBody(DOMAIN_ID, AUTHOR_USER_ID))
    }
    if (url.includes('/v1/ledgers')) {
      return ok(ledgersBody([{ id: 'xrpl-1', type: 'XRPL' }]))
    }
    if (method === 'POST' && url.endsWith('/parameters-compute')) {
      recorded.computes.push({ url, body: parse(request) })
      return ok({ id: 'compute-1', status: 'Pending' })
    }
    if (url.includes('/parameters-compute/compute-1')) {
      const index = Math.min(recorded.computePolls.length, statuses.length - 1)
      recorded.computePolls.push(url)
      return ok(statuses[index])
    }
    if (url.includes('/intents/dry-run')) {
      return (
        routes.dryRun ??
        ok({
          success: true,
          type: 'v0_CreateTransactionOrder',
          result: { type: 'Success' },
          estimate: { type: 'XRPL' },
        })
      )
    }
    if (method === 'POST' && url.endsWith('/v1/intents')) {
      const body = parse(request)
      recorded.intents.push(body)
      batchIntentPosted ||= JSON.stringify(body).includes(INTENT_ID)
      return ok({ requestId: 'req-1' })
    }
    if (url.includes('/transactions')) {
      const isBatch = url.includes(INTENT_ID)
      return ok({
        count: 1,
        items: [
          {
            id: 'tx-1',
            orderReference: { id: 'order', domainId: DOMAIN_ID },
            ledgerTransactionData: {
              ledgerStatus: 'Confirmed',
              failure: null,
              ledgerTransactionId: isBatch ? OUTER_HASH : TICKET_HASH,
              ledgerData: null,
            },
          },
        ],
      })
    }
    if (url.includes(`/intents/${INTENT_ID}`)) {
      return batchIntentPosted
        ? ok(intentBody(INTENT_ID, 'Executed'))
        : status(404, { reason: 'NotFound' })
    }
    if (url.includes('/intents/')) {
      return ok(intentBody('ticket', 'Executed'))
    }
    if (url.includes('/addresses')) {
      return ok(
        addressesBody([
          {
            address: SUBMITTER,
            scope: 'External',
            ledgerId: 'xrpl-1',
            accountId: SUBMITTER_ID,
          },
        ]),
      )
    }
    if (url.includes('/accounts')) {
      return ok(accountsBody([{ id: SUBMITTER_ID, ledgerId: 'xrpl-1' }]))
    }
    throw new Error(`unexpected request: ${method} ${url}`)
  })
}

/**
 * Fill a Batch the way the ledger's autofill does: a transaction that uses a
 * ticket keeps it and takes no sequence number.
 *
 * @param batch - The Batch to fill.
 * @returns The filled Batch.
 */
function fill(batch: Batch): Batch {
  let next = OUTER_SEQUENCE + 1
  return {
    ...batch,
    Sequence: OUTER_SEQUENCE,
    Fee: '60',
    LastLedgerSequence: 600,
    RawTransactions: batch.RawTransactions.map((raw) => {
      const inner = { ...raw.RawTransaction, Fee: '0', SigningPubKey: '' }
      if (inner.TicketSequence === undefined) {
        inner.Sequence = next
        next += 1
      }
      return { RawTransaction: inner }
    }),
  }
}

/**
 * A fake ledger that fills a Batch deterministically, reports the Batch as
 * validated, and reports the ticket a `TicketCreate` created.
 *
 * @param ticketNodes - The nodes the ticket transaction's metadata lists.
 * @returns The ledger.
 */
function batchLedger(ticketNodes: unknown[]): LedgerPort {
  const base = fakeLedger(OUTER_HASH)
  return {
    ...base,
    autofill: async (transaction): Promise<Transaction> =>
      fill(transaction as Batch),
    async request<T>(req: LedgerRequest): Promise<T> {
      if (req.command === 'ledger_current') {
        return {
          result: { ledger_current_index: CURRENT_LEDGER },
        } as unknown as T
      }
      if (req.command === 'tx' && req.transaction === TICKET_HASH) {
        return {
          result: {
            hash: TICKET_HASH,
            validated: true,
            meta: {
              TransactionResult: 'tesSUCCESS',
              AffectedNodes: ticketNodes,
            },
          },
        } as unknown as T
      }
      return base.request<T>(req)
    },
  }
}

/** The metadata nodes of a `TicketCreate` that created one ticket. */
const TICKET_NODES = [
  { ModifiedNode: { LedgerEntryType: 'AccountRoot' } },
  {
    CreatedNode: {
      LedgerEntryType: 'Ticket',
      NewFields: { Account: SUBMITTER, TicketSequence: CREATED_TICKET },
    },
  },
]

/** A custodian over the fake instance, with everything a test inspects. */
interface Harness {
  readonly custody: RippleCustody
  readonly recorded: Recorded

  /** Build a submit request for a Batch's operations. */
  readonly request: (
    operations: readonly BatchRequestOperation[],
    overrides?: { cosigners?: readonly Account[]; timeoutMs?: number },
  ) => BatchSubmitRequest

  /** One of the custodian's other accounts. */
  readonly other: Account
}

/**
 * Construct a RippleCustody over the fake instance.
 *
 * @param routes - Per-test overrides.
 * @param options - Construction overrides.
 * @param options.ticketNodes - The nodes the ticket transaction's metadata
 * lists.
 * @param options.allowRawSigning - Enable raw signing, which co-signing uses.
 * @returns The harness.
 */
async function makeHarness(
  routes: Routes = {},
  options: { ticketNodes?: unknown[]; allowRawSigning?: boolean } = {},
): Promise<Harness> {
  const { ticketNodes = TICKET_NODES } = options
  const recorded: Recorded = { computes: [], intents: [], computePolls: [] }
  const custody = await RippleCustody.create({
    gatewayUrl: 'https://custody.example.com',
    auth: {
      signingKey: SIGNING_KEY,
      tokenUrl: 'https://auth.example.com/token',
    },
    domainId: DOMAIN_ID,
    primary: SUBMITTER,
    allowRawSigning: options.allowRawSigning,
    http: buildHttp(routes, recorded),
  })
  const ledger = batchLedger(ticketNodes)
  const account = (address: string, custodianRef: string): Account => ({
    address,
    custodianRef,
    ledgerId: 'xrpl-1',
    signer: custody,
  })
  return {
    custody,
    recorded,
    other: account(OTHER, OTHER_ID),
    request: (operations, overrides = {}) => ({
      batch: {
        TransactionType: 'Batch',
        Account: SUBMITTER,
        Flags: BatchFlags.tfAllOrNothing,
        RawTransactions: operations
          .filter(
            (operation): operation is Inner => !('signerBuilt' in operation),
          )
          .map((inner) => ({ RawTransaction: inner })),
      },
      operations,
      cosigners: overrides.cosigners ?? [],
      context: {
        account: account(SUBMITTER, SUBMITTER_ID),
        ledger,
        idempotencyKey: INTENT_ID,
        timeoutMs: overrides.timeoutMs,
      },
    }),
  }
}

/** Request JSON read without a schema: every property is more of the same. */
interface Loose {
  readonly [key: string]: Loose
}

/**
 * Read the order's operation out of an intent body.
 *
 * @param body - The request body.
 * @returns The operation.
 */
function operationOf(body: Record<string, unknown>): Loose {
  return (body.request as Loose).payload.parameters.operation
}

/**
 * The fake instance's spec without the proof-compute endpoint.
 *
 * @returns The document.
 */
function specWithoutCompute(): Record<string, unknown> {
  return {
    ...SPEC,
    paths: Object.fromEntries(
      Object.entries(SPEC.paths).filter(([path]) => path !== COMPUTE_PATH),
    ),
  }
}

/**
 * Hex bytes as Custody's operation carries them.
 *
 * @param hex - The bytes in hex.
 * @returns The same bytes in base64.
 */
function base64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64')
}

let warn: jest.SpyInstance
beforeEach(() => {
  warn = jest.spyOn(process, 'emitWarning').mockReturnValue(undefined)
})
afterEach(() => {
  warn.mockRestore()
})

describe('RippleCustody.submitBatch with a confidential transfer', () => {
  it('computes the proof for the caller’s ticket and states every sequence number', async () => {
    const { custody, recorded, request } = await makeHarness()

    const result = await custody.submitBatch(
      request([transfer(SUBMITTER, 77), payment(SUBMITTER)]),
    )

    expect(result).toMatchObject({ intentId: INTENT_ID, txHash: OUTER_HASH })
    expect(recorded.computes).toHaveLength(1)
    expect(recorded.computes[0].url).toContain(
      `/accounts/${SUBMITTER_ID}/parameters-compute`,
    )
    expect(recorded.computes[0].body).toStrictEqual({
      type: 'cmpt-send',
      tokenIdentifier: { issuanceId: TOKEN },
      amount: '300',
      destination: DESTINATION,
      ledgerId: 'xrpl-1',
      ticketSequence: 77,
    })
    // No ticket was created: the Batch is the only intent.
    expect(recorded.intents).toHaveLength(1)
    const operation = operationOf(recorded.intents[0])
    expect(operation).toMatchObject({
      type: 'Batch',
      executionMode: 'AllOrNothing',
      batchSigners: [],
      sequencing: { type: 'AccountSequence', value: OUTER_SEQUENCE },
      lastLedgerSequence: CURRENT_LEDGER + 20,
    })
    expect(operation.entries).toStrictEqual([
      {
        type: 'SubmitterOperation',
        sequencing: { type: 'Ticket', value: 77 },
        operation: {
          type: 'ConfidentialMPTSend',
          tokenIdentifier: { issuanceId: TOKEN, type: 'MPTokenIssuanceId' },
          destination: { address: DESTINATION, type: 'Address' },
          amount: '300',
          senderEncryptedBalance: 'AA07',
          senderEncryptedBalanceVersion: 4,
          cryptographicFields: {
            type: 'Send',
            senderEncryptedAmount: base64('aa01'),
            destinationEncryptedAmount: base64('aa02'),
            issuerEncryptedAmount: base64('aa03'),
            balanceCommitment: base64('aa04'),
            amountCommitment: base64('aa05'),
            zkProof: base64('aa06'),
          },
        },
      },
      {
        type: 'SubmitterOperation',
        sequencing: { type: 'AccountSequence', value: OUTER_SEQUENCE + 1 },
        operation: expect.objectContaining({ type: 'Payment' }) as unknown,
      },
    ])
  })

  it('creates a ticket first when the caller passes none', async () => {
    const { custody, recorded, request } = await makeHarness()

    await custody.submitBatch(
      request([payment(SUBMITTER), transfer(SUBMITTER)]),
    )

    expect(recorded.intents).toHaveLength(2)
    expect(operationOf(recorded.intents[0])).toStrictEqual({
      type: 'TicketCreate',
      ticketCount: 1,
    })
    expect(recorded.computes[0].body.ticketSequence).toBe(CREATED_TICKET)
    expect(
      operationOf(recorded.intents[1]).entries[1].sequencing,
    ).toStrictEqual({ type: 'Ticket', value: CREATED_TICKET })
  })

  it('passes on the amount encrypted to an auditor', async () => {
    const { custody, recorded, request } = await makeHarness({
      compute: [
        {
          id: 'compute-1',
          status: 'Completed',
          cryptographicFields: { ...COMPUTED, auditorEncryptedAmount: 'aa08' },
        },
      ],
    })

    await custody.submitBatch(
      request([transfer(SUBMITTER, 77), payment(SUBMITTER)]),
    )

    const [entry] = operationOf(recorded.intents[0]).entries as unknown as [
      Loose,
    ]
    expect(entry.operation.cryptographicFields.auditorEncryptedAmount).toBe(
      base64('aa08'),
    )
  })

  it('waits for a proof that is still being computed', async () => {
    jest.useFakeTimers()
    try {
      const { custody, recorded, request } = await makeHarness({
        compute: [
          { id: 'compute-1', status: 'Pending' },
          { id: 'compute-1', status: 'Preparing' },
          {
            id: 'compute-1',
            status: 'Completed',
            cryptographicFields: COMPUTED,
          },
        ],
      })

      const submitted = custody.submitBatch(
        request([transfer(SUBMITTER, 77), payment(SUBMITTER)]),
      )
      await jest.advanceTimersByTimeAsync(10_000)
      await submitted

      expect(recorded.computePolls).toHaveLength(3)
      expect(recorded.intents).toHaveLength(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('builds nothing again for a Batch Custody already holds', async () => {
    const { custody, recorded, request } = await makeHarness({
      batchIntentExists: true,
    })

    const result = await custody.submitBatch(
      request([transfer(SUBMITTER), payment(SUBMITTER)]),
    )

    expect(result.intentId).toBe(INTENT_ID)
    expect(recorded.computes).toHaveLength(0)
    expect(recorded.intents).toHaveLength(0)
  })

  it('computes the proof as the account the transfer comes from', async () => {
    // The dry-run is failed on purpose: the test only needs the compute call.
    const { custody, recorded, request, other } = await makeHarness(
      {
        dryRun: ok({
          success: false,
          type: 'v0_CreateTransactionOrder',
          result: { type: 'Failure', reason: 'stopped here' },
        }),
      },
      { allowRawSigning: true },
    )

    await failureOf(
      custody.submitBatch(
        request([transfer(OTHER, 88), payment(SUBMITTER)], {
          cosigners: [other],
        }),
      ),
    )

    expect(recorded.computes).toHaveLength(1)
    expect(recorded.computes[0].url).toContain(
      `/accounts/${OTHER_ID}/parameters-compute`,
    )
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses a co-signer that cannot sign before a ticket or a proof is spent', async () => {
    const { custody, recorded, request, other } = await makeHarness()

    const error = await failureOf(
      custody.submitBatch(
        request([transfer(OTHER), payment(SUBMITTER)], { cosigners: [other] }),
      ),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(/allowRawSigning/u)
    expect(recorded.computes).toHaveLength(0)
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses a transfer from an account the Batch does not name', async () => {
    const { custody, recorded, request } = await makeHarness()

    const error = await failureOf(
      custody.submitBatch(request([transfer(OTHER, 5), payment(SUBMITTER)])),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect(recorded.computes).toHaveLength(0)
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses any other confidential operation', async () => {
    const { custody, recorded, request } = await makeHarness()

    const error = await failureOf(
      custody.submitBatch(
        request([
          {
            signerBuilt: {
              operation: 'mergeInbox',
              account: SUBMITTER,
              mptIssuanceID: TOKEN,
            },
          },
          payment(SUBMITTER),
        ]),
      ),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(/only a transfer/u)
    expect(recorded.intents).toHaveLength(0)
  })

  it('reports a proof Custody could not compute, and proposes nothing', async () => {
    const { custody, recorded, request } = await makeHarness({
      compute: [
        { id: 'compute-1', status: 'Failed', error: 'insufficient balance' },
      ],
    })

    const error = await failureOf(
      custody.submitBatch(
        request([transfer(SUBMITTER, 77), payment(SUBMITTER)]),
      ),
    )

    expect(error).toBeInstanceOf(SimpleXRPLError)
    expect((error as Error).message).toMatch(/insufficient balance/u)
    expect(recorded.intents).toHaveLength(0)
  })

  it('gives up on a proof that does not finish in time', async () => {
    const { custody, recorded, request } = await makeHarness({
      compute: [{ id: 'compute-1', status: 'Preparing' }],
    })

    const error = await failureOf(
      custody.submitBatch(
        request([transfer(SUBMITTER, 77), payment(SUBMITTER)], {
          timeoutMs: 0,
        }),
      ),
    )

    expect(error).toBeInstanceOf(SimpleXRPLError)
    expect((error as Error).message).toMatch(/in time/u)
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses a finished proof that lacks the balance it was computed against', async () => {
    const { senderEncryptedBalance: dropped, ...incomplete } = COMPUTED
    const { custody, recorded, request } = await makeHarness({
      compute: [
        {
          id: 'compute-1',
          status: 'Completed',
          cryptographicFields: incomplete,
        },
      ],
    })

    const error = await failureOf(
      custody.submitBatch(
        request([transfer(SUBMITTER, 77), payment(SUBMITTER)]),
      ),
    )

    expect(dropped).toBe('aa07')
    expect(error).toBeInstanceOf(SimpleXRPLError)
    expect((error as Error).message).toMatch(
      /did not return all of its fields/u,
    )
    expect(recorded.intents).toHaveLength(0)
  })

  it('stops when the validated ticket transaction records no ticket', async () => {
    const { custody, recorded, request } = await makeHarness(
      {},
      { ticketNodes: [{ ModifiedNode: { LedgerEntryType: 'AccountRoot' } }] },
    )

    const error = await failureOf(
      custody.submitBatch(request([transfer(SUBMITTER), payment(SUBMITTER)])),
    )

    expect(error).toBeInstanceOf(SimpleXRPLError)
    expect((error as Error).message).toMatch(/records none/u)
    expect(recorded.computes).toHaveLength(0)
  })
})

describe('RippleCustody.checkConfidential for an operation queued for a Batch', () => {
  const send: ConfidentialOperation = {
    operation: 'send',
    account: SUBMITTER,
    destination: DESTINATION,
    amount: BigInt(1),
    mptIssuanceID: TOKEN,
  }

  it('takes a transfer', async () => {
    const { custody } = await makeHarness()

    expect(() => {
      custody.checkConfidential(send, { inBatch: true })
    }).not.toThrow()
  })

  it.each(['convert', 'convertBack'] as const)(
    'refuses a %s, which it carries only on its own',
    async (operation) => {
      const { custody } = await makeHarness()
      const queued: ConfidentialOperation = {
        operation,
        account: SUBMITTER,
        amount: BigInt(1),
        mptIssuanceID: TOKEN,
      }

      expect(() => {
        custody.checkConfidential(queued)
      }).not.toThrow()
      expect(() => {
        custody.checkConfidential(queued, { inBatch: true })
      }).toThrow(SignerCapabilityError)
    },
  )

  it('refuses a merge and a clawback', async () => {
    const { custody } = await makeHarness()

    expect(() => {
      custody.checkConfidential(
        { operation: 'mergeInbox', account: SUBMITTER, mptIssuanceID: TOKEN },
        { inBatch: true },
      )
    }).toThrow(/only a transfer/u)
    expect(() => {
      custody.checkConfidential(
        {
          operation: 'clawback',
          account: SUBMITTER,
          holder: DESTINATION,
          mptIssuanceID: TOKEN,
        },
        { inBatch: true },
      )
    }).toThrow(/only a transfer/u)
  })

  it('refuses a transfer on an instance that computes no proof ahead of a Batch', async () => {
    const { custody } = await makeHarness({ spec: specWithoutCompute() })

    expect(() => {
      custody.checkConfidential(send)
    }).not.toThrow()
    expect(() => {
      custody.checkConfidential(send, { inBatch: true })
    }).toThrow(UnsupportedInVersionError)
  })
})

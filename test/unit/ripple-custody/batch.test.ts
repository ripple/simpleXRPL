import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { sign } from 'ripple-keypairs'
import {
  BatchFlags,
  ECDSA,
  GlobalFlags,
  Wallet,
  decodeAccountID,
  verifyKeypairSignature,
} from 'xrpl'
import type { Batch, Transaction } from 'xrpl'

import { RippleCustody } from '../../../src/custodians/ripple/ripple-custody.js'
import {
  batchSigningPayload,
  toCustodyBatchSigner,
} from '../../../src/custodians/ripple/submission/batch-cosign.js'
import type {
  HttpRequest,
  HttpResponse,
} from '../../../src/custodians/ripple/transport/http-port.js'
import type { Account, BatchSubmitRequest } from '../../../src/domain/index.js'
import {
  BatchCosignError,
  BatchSigningMismatchError,
  CustodyApiError,
  DryRunFailedError,
  IntentValidationError,
  SignerCapabilityError,
  UnsupportedInVersionError,
} from '../../../src/errors.js'
import { LocalSigner } from '../../../src/index.js'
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
  apiAccountBody,
  apiManifestBody,
  fakeLedger,
  intentBody,
  meBody,
  ok,
  status,
} from './test-utils.js'

const SUBMITTER = Wallet.generate().classicAddress
const SUBMITTER_ID = 'acc-1'
// A real key, so the co-signature Custody "returns" can be verified.
const CUSTODY_WALLET = Wallet.generate(ECDSA.secp256k1)
const CUSTODY_COSIGNER = CUSTODY_WALLET.classicAddress
const CUSTODY_COSIGNER_ID = 'acc-2'
const DESTINATION = Wallet.generate().classicAddress
const INTENT_ID = '0199aaaa-0000-7000-8000-000000000001'
const OUTER_HASH = 'B'.repeat(64)
const OUTER_SEQUENCE = 10
const COSIGNER_SEQUENCE = 50

const CUSTODY_PUBLIC_KEY = CUSTODY_WALLET.publicKey

/**
 * Read one of the vendored Custody specs.
 *
 * @param path - The spec's path under `openapi/custody`.
 * @returns The parsed document.
 */
function specOf(...path: string[]): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(process.cwd(), 'openapi', 'custody', ...path), 'utf8'),
  ) as Record<string, unknown>
}

// A pre-release spec that has the Batch operation, and an official one without.
const BATCH_SPEC = specOf('devbox', 'cmpt', 'public.json')

/**
 * The same spec with the Batch operation taken out: what an instance without
 * Batch serves. Built here so the test does not depend on which release first
 * ships it.
 *
 * @returns The document.
 */
function specWithoutBatch(): Record<string, unknown> {
  const spec = structuredClone(BATCH_SPEC) as {
    components: {
      schemas: Record<
        string,
        {
          oneOf?: Array<{ $ref?: string }>
          discriminator?: { mapping?: Record<string, string> }
        }
      >
    }
  }
  const union = spec.components.schemas.Core_XrplOperation
  union.oneOf = union.oneOf?.filter(
    (member) => !(member.$ref ?? '').endsWith('Core_XrplOperation_Batch'),
  )
  delete union.discriminator?.mapping?.Batch
  return spec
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
 * An outer Batch from the submitter, as `batch.submit` hands it over.
 *
 * @param inners - The inner transactions.
 * @returns The Batch, not autofilled.
 */
function batchOf(inners: readonly Inner[]): Batch {
  return {
    TransactionType: 'Batch',
    Account: SUBMITTER,
    Flags: BatchFlags.tfAllOrNothing,
    RawTransactions: inners.map((inner) => ({ RawTransaction: inner })),
  }
}

/**
 * Fill a Batch the way the ledger's autofill does.
 *
 * @param batch - The Batch to fill.
 * @returns The filled Batch.
 */
function fill(batch: Batch): Batch {
  const next = new Map<string, number>([[batch.Account, OUTER_SEQUENCE + 1]])
  return {
    ...batch,
    Sequence: OUTER_SEQUENCE,
    Fee: '60',
    LastLedgerSequence: 600,
    RawTransactions: batch.RawTransactions.map((raw) => {
      const inner = raw.RawTransaction
      const sequence = next.get(inner.Account) ?? COSIGNER_SEQUENCE
      next.set(inner.Account, sequence + 1)
      return {
        RawTransaction: {
          ...inner,
          Sequence: sequence,
          Fee: '0',
          SigningPubKey: '',
        },
      }
    }),
  }
}

/** One signer entry of Custody's dry-run signing data. */
interface SignerEntry {
  account: string
  participant: { type: 'Address'; address: string }
  signingPayload: string
  signingPayloadHash: string
}

/**
 * The signer entry Custody reports for a co-signer of `batch`.
 *
 * @param batch - The unfilled Batch under test.
 * @param account - The co-signer's address.
 * @returns The entry, with the payload Custody would compute.
 */
function signerEntry(batch: Batch, account: string): SignerEntry {
  return {
    account,
    participant: { type: 'Address', address: account },
    signingPayload: batchSigningPayload(fill(batch), account).toLowerCase(),
    signingPayloadHash: '',
  }
}

/**
 * A successful dry-run response for a Batch order.
 *
 * @param signers - The signer entries to report; none omits the signing data.
 * @returns The response body.
 */
function dryRunBody(signers?: readonly SignerEntry[]): Record<string, unknown> {
  return {
    success: true,
    type: 'v0_CreateTransactionOrder',
    result: { type: 'Success' },
    estimate: {
      type: 'XRPL',
      ...(signers === undefined
        ? {}
        : {
            batchSigningData: {
              executionMode: 'AllOrNothing',
              signers,
              signingPayload: '',
              signingPayloadHash: '',
              transactions: [],
            },
          }),
    },
  }
}

/** What a test can change about the fake Custody instance. */
interface Routes {
  spec?: unknown
  dryRun?: (body: Record<string, unknown>) => HttpResponse
  intentCreate?: (body: Record<string, unknown>) => HttpResponse

  /** Whether the Batch intent already exists before it is proposed. */
  batchIntentExists?: boolean
  batchIntentLookup?: () => HttpResponse

  /** The ledger status Custody reports for the Batch transaction. */
  ledgerStatus?: string

  /** A failure Custody records on the Batch transaction. */
  failure?: string

  /** The signature a co-sign manifest carries, hex. */
  manifestSignature?: string
}

/** The parsed bodies of the requests a test asserts on. */
interface Recorded {
  readonly dryRuns: Array<Record<string, unknown>>
  readonly intents: Array<Record<string, unknown>>
}

/**
 * Build the fake Custody transport.
 *
 * @param routes - Per-test overrides.
 * @param recorded - Receives the dry-run and intent bodies.
 * @returns The transport.
 */
function buildHttp(routes: Routes, recorded: Recorded): FakeHttpPort {
  let batchIntentPosted = routes.batchIntentExists ?? false
  const parse = (request: HttpRequest): Record<string, unknown> =>
    JSON.parse(request.body ?? '{}') as Record<string, unknown>
  // eslint-disable-next-line complexity -- a flat routing table
  return new FakeHttpPort((request: HttpRequest): HttpResponse => {
    const { url, method } = request
    if (url.includes('auth.example.com')) {
      return ok({ access_token: makeJwt({ exp: 9_999_999_999 }) })
    }
    if (url.includes('/api/OpenAPI')) {
      return ok(routes.spec ?? BATCH_SPEC)
    }
    if (url.endsWith('/v1/me')) {
      return ok(meBody(DOMAIN_ID, AUTHOR_USER_ID))
    }
    if (url.includes('/v1/ledgers')) {
      return ok(ledgersBody([{ id: 'xrpl-1', type: 'XRPL' }]))
    }
    if (url.includes('/intents/dry-run')) {
      const body = parse(request)
      recorded.dryRuns.push(body)
      return (routes.dryRun ?? ((): HttpResponse => ok(dryRunBody())))(body)
    }
    if (method === 'POST' && url.endsWith('/v1/intents')) {
      const body = parse(request)
      recorded.intents.push(body)
      const response = (
        routes.intentCreate ?? ((): HttpResponse => ok({ requestId: 'req-1' }))
      )(body)
      batchIntentPosted ||= url.length > 0
      return response
    }
    if (url.includes('/transactions')) {
      return ok({
        count: 1,
        items: [
          {
            id: 'tx-1',
            orderReference: { id: INTENT_ID, domainId: DOMAIN_ID },
            ledgerTransactionData: {
              ledgerStatus: routes.ledgerStatus ?? 'Confirmed',
              failure: routes.failure ?? null,
              ledgerTransactionId: OUTER_HASH,
              ledgerData: null,
            },
          },
        ],
      })
    }
    if (url.includes(`/intents/${INTENT_ID}`)) {
      if (routes.batchIntentLookup !== undefined) {
        return routes.batchIntentLookup()
      }
      return batchIntentPosted
        ? ok(intentBody(INTENT_ID, 'Executed'))
        : status(404, { reason: 'NotFound' })
    }
    if (url.includes('/intents/')) {
      return ok(intentBody('manifest', 'Executed'))
    }
    if (url.includes('/manifests/')) {
      return ok(
        apiManifestBody(
          'manifest',
          Buffer.from(routes.manifestSignature ?? 'c0ffee', 'hex').toString(
            'base64',
          ),
        ),
      )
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
    if (/\/accounts\/acc-\d$/u.test(url)) {
      return ok(
        apiAccountBody(
          url.slice(-5),
          Buffer.from(CUSTODY_PUBLIC_KEY, 'hex').toString('base64'),
        ),
      )
    }
    if (url.includes('/accounts')) {
      return ok(accountsBody([{ id: SUBMITTER_ID, ledgerId: 'xrpl-1' }]))
    }
    throw new Error(`unexpected request: ${method} ${url}`)
  })
}

/** A ledger whose autofill calls are recorded. */
interface BatchTestLedger extends LedgerPort {
  readonly autofills: Array<{ signersCount: number | undefined }>

  /** The current ledger index it reports; none by default. */
  currentIndex?: number
}

/**
 * A fake ledger that fills a Batch deterministically and reports the outer
 * transaction as validated and successful.
 *
 * @returns The ledger.
 */
function batchLedger(): BatchTestLedger {
  const autofills: Array<{ signersCount: number | undefined }> = []
  const base = fakeLedger(OUTER_HASH)
  const ledger: BatchTestLedger = {
    ...base,
    autofills,
    async autofill(transaction, signersCount): Promise<Transaction> {
      autofills.push({ signersCount })
      return fill(transaction as Batch)
    },
    async request<T>(req: LedgerRequest): Promise<T> {
      if (
        req.command === 'ledger_current' &&
        ledger.currentIndex !== undefined
      ) {
        return {
          result: { ledger_current_index: ledger.currentIndex },
        } as unknown as T
      }
      return base.request<T>(req)
    },
  }
  return ledger
}

/** A custodian over the fake instance, with everything a test inspects. */
interface Harness {
  readonly custody: RippleCustody
  readonly ledger: BatchTestLedger
  readonly recorded: Recorded

  /** Build a submit request for a Batch and its co-signers. */
  readonly request: (
    batch: Batch,
    cosigners?: readonly Account[],
  ) => BatchSubmitRequest
}

/**
 * Construct a RippleCustody over the fake instance.
 *
 * @param routes - Per-test overrides.
 * @param options - Construction overrides.
 * @param options.allowRawSigning - Enable raw signing.
 * @param options.defaultDryRun - Pre-flight every write.
 * @returns The harness.
 */
async function makeHarness(
  routes: Routes = {},
  options: { allowRawSigning?: boolean; defaultDryRun?: boolean } = {},
): Promise<Harness> {
  const recorded: Recorded = { dryRuns: [], intents: [] }
  const custody = await RippleCustody.create({
    gatewayUrl: 'https://custody.example.com',
    auth: {
      signingKey: SIGNING_KEY,
      tokenUrl: 'https://auth.example.com/token',
    },
    domainId: DOMAIN_ID,
    primary: SUBMITTER,
    allowRawSigning: options.allowRawSigning,
    defaultDryRun: options.defaultDryRun,
    http: buildHttp(routes, recorded),
  })
  const ledger = batchLedger()
  return {
    custody,
    ledger,
    recorded,
    request: (batch, cosigners = []) => ({
      batch,
      cosigners,
      context: {
        account: {
          address: SUBMITTER,
          custodianRef: SUBMITTER_ID,
          ledgerId: 'xrpl-1',
          signer: custody,
        },
        ledger,
        idempotencyKey: INTENT_ID,
      },
    }),
  }
}

/** Request JSON read without a schema: every property is more of the same. */
interface Loose {
  readonly [key: string]: Loose
}

/**
 * Read the intent payload out of a dry-run or intent body.
 *
 * @param body - The request body.
 * @returns The payload.
 */
function payloadOf(body: Record<string, unknown>): Loose {
  return ((body.request ?? body) as Loose).payload
}

/**
 * Read the Batch operation out of a dry-run or intent body.
 *
 * @param body - The request body.
 * @returns The operation.
 */
function operationOf(body: Record<string, unknown>): Loose {
  return payloadOf(body).parameters.operation
}

/**
 * A local account that co-signs.
 *
 * @returns The wallet and its account record.
 */
async function localCosigner(): Promise<{ wallet: Wallet; account: Account }> {
  const wallet = Wallet.generate()
  const signer = LocalSigner.fromSeed(wallet.seed as string)
  const [account] = await signer.listAccounts()
  return { wallet, account }
}

let warn: jest.SpyInstance
beforeEach(() => {
  warn = jest.spyOn(process, 'emitWarning').mockReturnValue(undefined)
})
afterEach(() => {
  warn.mockRestore()
})

describe('RippleCustody.submitBatch with only the submitter’s operations', () => {
  const batch = batchOf([payment(SUBMITTER), payment(SUBMITTER)])

  it('proposes one Batch order and leaves every sequence number to Custody', async () => {
    const { custody, ledger, recorded, request } = await makeHarness()

    const result = await custody.submitBatch(request(batch))

    expect(result).toMatchObject({
      source: 'custody',
      intentId: INTENT_ID,
      txHash: OUTER_HASH,
    })
    expect(ledger.autofills).toHaveLength(0)
    expect(recorded.dryRuns).toHaveLength(0)
    expect(recorded.intents).toHaveLength(1)
    const [intent] = recorded.intents
    expect((intent.request as Loose).id).toBe(INTENT_ID)
    expect(payloadOf(intent)).toMatchObject({
      id: INTENT_ID,
      accountId: SUBMITTER_ID,
      ledgerId: 'xrpl-1',
      type: 'v0_CreateTransactionOrder',
    })
    const operation = operationOf(intent)
    expect(operation).toMatchObject({
      type: 'Batch',
      executionMode: 'AllOrNothing',
      batchSigners: [],
      sequencing: { type: 'PlatformManaged' },
    })
    expect(operation.entries).toHaveLength(2)
    expect(operation.entries[0]).toMatchObject({
      type: 'SubmitterOperation',
      sequencing: { type: 'PlatformManaged' },
      operation: { type: 'Payment', amount: '1000' },
    })
  })

  it('refuses an operation Custody cannot batch before proposing anything', async () => {
    const { custody, recorded, request } = await makeHarness()
    const cancel = {
      TransactionType: 'OfferCancel',
      Account: SUBMITTER,
      OfferSequence: 3,
      Flags: GlobalFlags.tfInnerBatchTxn,
    } as Inner

    await expect(
      custody.submitBatch(request(batchOf([payment(SUBMITTER), cancel]))),
    ).rejects.toThrow(SignerCapabilityError)
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses up front on an instance with no Batch operation', async () => {
    const { custody, recorded, request } = await makeHarness({
      spec: specWithoutBatch(),
    })

    await expect(custody.submitBatch(request(batch))).rejects.toThrow(
      UnsupportedInVersionError,
    )
    expect(recorded.intents).toHaveLength(0)
  })

  it('resolves the existing intent when the key was already used', async () => {
    const { custody, request } = await makeHarness({
      intentCreate: () => status(409, { reason: 'Conflict' }),
    })

    const result = await custody.submitBatch(request(batch))

    expect(result.intentId).toBe(INTENT_ID)
    expect(result.txHash).toBe(OUTER_HASH)
  })

  it('surfaces any other failure to propose', async () => {
    const { custody, request } = await makeHarness({
      intentCreate: () => status(500, { reason: 'Boom' }),
    })

    await expect(custody.submitBatch(request(batch))).rejects.toThrow(
      CustodyApiError,
    )
  })

  it('trusts the ledger when Custody marks a Batch that landed as replaced', async () => {
    const { custody, request } = await makeHarness({ ledgerStatus: 'Replaced' })

    const result = await custody.submitBatch(request(batch))

    expect(result.txHash).toBe(OUTER_HASH)
  })

  it('returns a Batch Custody tags as partly failed, leaving the outcome to the ledger', async () => {
    const { custody, request } = await makeHarness({
      failure: 'PartiallyFailedOnChain',
    })

    const result = await custody.submitBatch(request(batch))

    // Not "will not confirm, retry with a fresh key": part of it landed.
    expect(result.txHash).toBe(OUTER_HASH)
  })

  it('pre-flights the Batch when dry-run is on, and stops if it fails', async () => {
    const { custody, recorded, request } = await makeHarness(
      {
        dryRun: () =>
          ok({
            success: false,
            type: 'v0_CreateTransactionOrder',
            errors: ['insufficient funds'],
          }),
      },
      { defaultDryRun: true },
    )

    await expect(custody.submitBatch(request(batch))).rejects.toThrow(
      DryRunFailedError,
    )
    expect(recorded.dryRuns).toHaveLength(1)
    expect(recorded.intents).toHaveLength(0)
  })
})

describe('RippleCustody.submitBatch with another account’s operation', () => {
  it('fixes the sequence numbers, checks what Custody asks the co-signer to sign, then proposes with the signature', async () => {
    const { wallet, account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, ledger, recorded, request } = await makeHarness({
      dryRun: () => ok(dryRunBody([signerEntry(batch, account.address)])),
    })

    const result = await custody.submitBatch(request(batch, [account]))

    expect(result.txHash).toBe(OUTER_HASH)
    // The fee must cover one extra signature.
    expect(ledger.autofills).toEqual([{ signersCount: 1 }])

    // The dry-run carries explicit sequencing and no signatures yet.
    expect(recorded.dryRuns).toHaveLength(1)
    const draft = operationOf(recorded.dryRuns[0])
    expect(draft.batchSigners).toEqual([])
    expect(draft.sequencing).toEqual({
      type: 'AccountSequence',
      value: OUTER_SEQUENCE,
    })
    expect(draft.entries).toMatchObject([
      {
        type: 'SubmitterOperation',
        sequencing: { type: 'AccountSequence', value: OUTER_SEQUENCE + 1 },
      },
      {
        type: 'ParticipantOperation',
        participant: { type: 'Address', address: account.address },
        sequencing: { type: 'AccountSequence', value: COSIGNER_SEQUENCE },
      },
    ])
    // A dry-run creates nothing, so it does not use up the intent's id.
    expect(recorded.dryRuns[0].id).not.toBe(INTENT_ID)

    // The proposal is the same Batch plus the co-signature.
    expect(recorded.intents).toHaveLength(1)
    const proposed = operationOf(recorded.intents[0])
    expect(proposed.entries).toEqual(draft.entries)
    expect(proposed.batchSigners).toHaveLength(1)
    const signer = proposed.batchSigners[0]
    expect(signer.participant).toEqual({
      type: 'Address',
      address: account.address,
    })
    expect(signer.publicKey).toBe(wallet.publicKey)
    // The wallet signed with the client library's own idea of the payload; it
    // verifying against ours shows the two agree.
    expect(
      verifyKeypairSignature(
        batchSigningPayload(fill(batch), account.address),
        signer.signature as unknown as string,
        wallet.publicKey,
      ),
    ).toBe(true)
  })

  it('sends two co-signatures in ascending account order and with a fresh expiry', async () => {
    const first = await localCosigner()
    const second = await localCosigner()
    const batch = batchOf([
      payment(SUBMITTER),
      payment(first.account.address),
      payment(second.account.address),
    ])
    const accountId = (address: string): string =>
      Buffer.from(decodeAccountID(address)).toString('hex')
    const ascending = [first.account, second.account].sort((left, right) =>
      accountId(left.address).localeCompare(accountId(right.address)),
    )
    const { custody, ledger, recorded, request } = await makeHarness({
      dryRun: () =>
        ok(
          dryRunBody(
            ascending.map((account) => signerEntry(batch, account.address)),
          ),
        ),
    })
    ledger.currentIndex = 1000

    // Handed over in descending order, as first appearance could give.
    await custody.submitBatch(request(batch, Array.from(ascending).reverse()))

    const proposed = operationOf(recorded.intents[0])
    expect([
      proposed.batchSigners[0].participant.address,
      proposed.batchSigners[1].participant.address,
    ]).toEqual(ascending.map((account) => account.address))
    // The dry-run carried autofill's expiry; the proposal is stamped afresh.
    expect(operationOf(recorded.dryRuns[0]).lastLedgerSequence).toBe(600)
    expect(proposed.lastLedgerSequence).toBe(1020)
    // The caller's Batch is left as described.
    expect(batch.RawTransactions[0].RawTransaction.Sequence).toBeUndefined()
  })

  it('reports a co-signer that did not sign as such, and proposes nothing', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, recorded, request } = await makeHarness({
      dryRun: () => ok(dryRunBody([signerEntry(batch, account.address)])),
    })
    jest
      .spyOn(account.signer as LocalSigner, 'signBatch')
      .mockRejectedValue(new Error('approval still pending.'))

    const failure = await failureOf(
      custody.submitBatch(request(batch, [account])),
    )

    expect(failure).toBeInstanceOf(BatchCosignError)
    expect((failure as BatchCosignError).account).toBe(account.address)
    expect((failure as Error).message).toMatch(/was not proposed/u)
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses a Custody co-signer without raw signing before anything is sent', async () => {
    const batch = batchOf([payment(SUBMITTER), payment(CUSTODY_COSIGNER)])
    const { custody, ledger, recorded, request } = await makeHarness()
    const cosigner: Account = {
      address: CUSTODY_COSIGNER,
      custodianRef: CUSTODY_COSIGNER_ID,
      signer: custody,
    }

    await expect(
      custody.submitBatch(request(batch, [cosigner])),
    ).rejects.toThrow(/allowRawSigning is disabled/u)
    expect(ledger.autofills).toHaveLength(0)
    expect(recorded.dryRuns).toHaveLength(0)
    expect(recorded.intents).toHaveLength(0)
  })

  it('signs nothing when Custody’s payload is not the one this Batch implies', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const tampered = {
      ...signerEntry(batch, account.address),
      // The payload of a Batch that pays someone else.
      signingPayload: batchSigningPayload(
        fill(
          batchOf([
            payment(SUBMITTER),
            { ...payment(account.address), Amount: '999999' } as Inner,
          ]),
        ),
        account.address,
      ),
    }
    const { custody, recorded, request } = await makeHarness({
      dryRun: () => ok(dryRunBody([tampered])),
    })
    const signBatch = jest.spyOn(account.signer as LocalSigner, 'signBatch')

    const failure = await failureOf(
      custody.submitBatch(request(batch, [account])),
    )

    expect(failure).toBeInstanceOf(BatchSigningMismatchError)
    expect((failure as BatchSigningMismatchError).account).toBe(account.address)
    expect(signBatch).not.toHaveBeenCalled()
    expect(recorded.intents).toHaveLength(0)
  })

  it('signs nothing when Custody asks for a signature from an account outside the Batch', async () => {
    const { account } = await localCosigner()
    const stranger = Wallet.generate().classicAddress
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, recorded, request } = await makeHarness({
      dryRun: () =>
        ok(
          dryRunBody([
            signerEntry(batch, account.address),
            signerEntry(batch, stranger),
          ]),
        ),
    })

    await expect(
      custody.submitBatch(request(batch, [account])),
    ).rejects.toThrow(BatchSigningMismatchError)
    expect(recorded.intents).toHaveLength(0)
  })

  it('signs nothing when Custody returns no payload for a co-signer', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, recorded, request } = await makeHarness({
      dryRun: () => ok(dryRunBody([])),
    })

    await expect(
      custody.submitBatch(request(batch, [account])),
    ).rejects.toThrow(/no signing payload/u)
    expect(recorded.intents).toHaveLength(0)
  })

  it('reports a failed dry-run and proposes nothing', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, recorded, request } = await makeHarness({
      dryRun: () =>
        ok({
          success: false,
          type: 'v0_CreateTransactionOrder',
          errors: ['sequence already used'],
        }),
    })

    await expect(
      custody.submitBatch(request(batch, [account])),
    ).rejects.toThrow(DryRunFailedError)
    expect(recorded.intents).toHaveLength(0)
  })

  it('reports an instance that returns no signing data', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, request } = await makeHarness()

    await expect(
      custody.submitBatch(request(batch, [account])),
    ).rejects.toThrow(/no signing data/u)
  })

  it('resolves an intent that already exists without signing again', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, ledger, recorded, request } = await makeHarness({
      batchIntentExists: true,
    })
    const signBatch = jest.spyOn(account.signer as LocalSigner, 'signBatch')

    const result = await custody.submitBatch(request(batch, [account]))

    expect(result.txHash).toBe(OUTER_HASH)
    expect(signBatch).not.toHaveBeenCalled()
    expect(ledger.autofills).toHaveLength(0)
    expect(recorded.dryRuns).toHaveLength(0)
    expect(recorded.intents).toHaveLength(0)
  })

  it('surfaces a failed lookup of the existing intent', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, request } = await makeHarness({
      batchIntentLookup: () => status(500, { reason: 'Boom' }),
    })

    await expect(
      custody.submitBatch(request(batch, [account])),
    ).rejects.toThrow(CustodyApiError)
  })

  it('has a Custody account co-sign through a manifest when raw signing is enabled', async () => {
    const batch = batchOf([payment(SUBMITTER), payment(CUSTODY_COSIGNER)])
    const payload = batchSigningPayload(fill(batch), CUSTODY_COSIGNER)
    const signature = sign(payload, CUSTODY_WALLET.privateKey)
    const { custody, recorded, request } = await makeHarness(
      {
        dryRun: () => ok(dryRunBody([signerEntry(batch, CUSTODY_COSIGNER)])),
        manifestSignature: signature,
      },
      { allowRawSigning: true },
    )
    const cosigner: Account = {
      address: CUSTODY_COSIGNER,
      custodianRef: CUSTODY_COSIGNER_ID,
      ledgerId: 'xrpl-1',
      signer: custody,
    }

    await custody.submitBatch(request(batch, [cosigner]))

    // First the manifest that signs the co-signing payload, then the Batch.
    expect(recorded.intents).toHaveLength(2)
    const manifest = payloadOf(recorded.intents[0])
    expect(manifest).toMatchObject({
      type: 'v0_SignManifest',
      accountId: CUSTODY_COSIGNER_ID,
      ledgerId: 'xrpl-1',
      content: {
        type: 'Unsafe',
        value: Buffer.from(payload, 'hex').toString('base64'),
      },
      // The approver sees what this account's signature authorizes.
      customProperties: {
        operation2: `Payment from ${CUSTODY_COSIGNER}, destination ${DESTINATION}, amount 1000 drops`,
      },
    })
    expect(manifest.customProperties.operation1).toBeUndefined()
    expect(manifest.id).not.toBe(INTENT_ID)
    expect(operationOf(recorded.intents[1]).batchSigners).toEqual([
      {
        participant: { type: 'Address', address: CUSTODY_COSIGNER },
        publicKey: CUSTODY_PUBLIC_KEY,
        signature: signature.toUpperCase(),
      },
    ])
  })

  it('refuses a Custody co-signature that does not verify, before proposing the Batch', async () => {
    const batch = batchOf([payment(SUBMITTER), payment(CUSTODY_COSIGNER)])
    const { custody, recorded, request } = await makeHarness(
      { dryRun: () => ok(dryRunBody([signerEntry(batch, CUSTODY_COSIGNER)])) },
      { allowRawSigning: true },
    )
    const cosigner: Account = {
      address: CUSTODY_COSIGNER,
      custodianRef: CUSTODY_COSIGNER_ID,
      ledgerId: 'xrpl-1',
      signer: custody,
    }

    await expect(
      custody.submitBatch(request(batch, [cosigner])),
    ).rejects.toThrow(/does not verify/u)
    // Only the manifest was posted.
    expect(recorded.intents).toHaveLength(1)
  })
})

describe('RippleCustody.submitBatch with Custody references', () => {
  const ENDPOINT = { type: 'Endpoint', endpointId: 'endpoint-1' }
  const BOUND = {
    Destination: { ref: { endpointId: 'endpoint-1' }, address: DESTINATION },
  }
  const PLAIN = { type: 'Address', address: DESTINATION }

  it('names each reference in the Batch it proposes for one account', async () => {
    const batch = batchOf([payment(SUBMITTER), payment(SUBMITTER)])
    const { custody, recorded, request } = await makeHarness()

    await custody.submitBatch({
      ...request(batch),
      partyRefs: [undefined, BOUND],
    })

    expect(operationOf(recorded.intents[0]).entries).toMatchObject([
      { operation: { destination: PLAIN } },
      { operation: { destination: ENDPOINT } },
    ])
  })

  it('names each reference both when asking what to sign and in the co-signed proposal', async () => {
    const { account } = await localCosigner()
    const batch = batchOf([payment(SUBMITTER), payment(account.address)])
    const { custody, recorded, request } = await makeHarness({
      dryRun: () => ok(dryRunBody([signerEntry(batch, account.address)])),
    })

    await custody.submitBatch({
      ...request(batch, [account]),
      partyRefs: [BOUND, undefined],
    })

    // Custody resolves a reference in the signing data it returns, so a
    // proposal that dropped it would still verify: both are pinned here.
    const expected = [
      { operation: { destination: ENDPOINT } },
      { operation: { destination: PLAIN } },
    ]
    expect(operationOf(recorded.dryRuns[0]).entries).toMatchObject(expected)
    expect(operationOf(recorded.intents[0]).entries).toMatchObject(expected)
  })

  it('refuses a reference at the position of another inner transaction', async () => {
    const elsewhere = Wallet.generate().classicAddress
    const batch = batchOf([
      payment(SUBMITTER),
      { ...payment(SUBMITTER), Destination: elsewhere },
    ])
    const { custody, recorded, request } = await makeHarness()

    await expect(
      custody.submitBatch({
        ...request(batch),
        partyRefs: [undefined, BOUND],
      }),
    ).rejects.toBeInstanceOf(IntentValidationError)
    expect(recorded.intents).toHaveLength(0)
  })
})

describe('RippleCustody.signBatch', () => {
  it('refuses to co-sign when raw signing is disabled', async () => {
    const { custody, recorded } = await makeHarness()
    const batch = fill(batchOf([payment(SUBMITTER), payment(CUSTODY_COSIGNER)]))

    await expect(
      custody.signBatch({
        batch,
        account: {
          address: CUSTODY_COSIGNER,
          custodianRef: CUSTODY_COSIGNER_ID,
          signer: custody,
        },
      }),
    ).rejects.toThrow(/allowRawSigning is disabled/u)
    expect(recorded.intents).toHaveLength(0)
  })
})

describe('batchSigningPayload', () => {
  it('uses the ticket when the Batch has no sequence number', () => {
    const withSequence = fill(batchOf([payment(SUBMITTER), payment(SUBMITTER)]))
    const withTicket = { ...withSequence, Sequence: 0, TicketSequence: 77 }

    expect(batchSigningPayload(withTicket, SUBMITTER)).not.toBe(
      batchSigningPayload(withSequence, SUBMITTER),
    )
    expect(batchSigningPayload(withTicket, SUBMITTER)).toBe(
      batchSigningPayload({ ...withSequence, Sequence: 77 }, SUBMITTER),
    )
  })
})

describe('toCustodyBatchSigner', () => {
  it('refuses a multi-signed co-signature', () => {
    expect(() =>
      toCustodyBatchSigner(
        { BatchSigner: { Account: CUSTODY_COSIGNER, Signers: [] } },
        { type: 'Address', address: CUSTODY_COSIGNER },
      ),
    ).toThrow(SignerCapabilityError)
  })
})

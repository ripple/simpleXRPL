import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  MPTokenIssuanceCreateFlags,
  MPTokenIssuanceSetFlags,
  Wallet,
  deriveConfidentialKeypair,
} from 'xrpl'
import type { Transaction, TxResponse } from 'xrpl'

import { RippleCustody } from '../../../src/custodians/ripple/ripple-custody.js'
import type {
  HttpRequest,
  HttpResponse,
} from '../../../src/custodians/ripple/transport/http-port.js'
import type {
  Account,
  ConfidentialOperation,
  ConfidentialSubmitRequest,
  SubmissionContext,
} from '../../../src/domain/index.js'
import {
  ConfidentialKeyError,
  DryRunFailedError,
  IntentValidationError,
  SignerCapabilityError,
  UnsupportedInVersionError,
} from '../../../src/errors.js'
import {
  confidentialWorld,
  setConfidentialBalance,
} from '../confidential/confidential-fixture.js'
import type { ConfidentialWorld } from '../confidential/confidential-fixture.js'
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
  fakeLedger,
  intentBody,
  meBody,
  ok,
  status,
} from './test-utils.js'

const HOLDER = Wallet.generate().classicAddress
const HOLDER_ID = 'acc-1'
const OTHER = Wallet.generate().classicAddress
const LEDGER_ID = 'xrpl-1'
const INTENT_ID = '0199aaaa-0000-7000-8000-000000000001'
const HASH = 'C'.repeat(64)
const ISSUANCE = '00000001ABCDEF0123456789ABCDEF0123456789ABCDEF01'

// A confidential public key as the ledger shows it, and as Custody's API does.
const KEY_HEX = `02${'AB'.repeat(32)}`
const KEY_BASE64 = Buffer.from(KEY_HEX, 'hex').toString('base64')
const AUDITOR_HEX = `03${'CD'.repeat(32)}`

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

// A pre-release spec that has the confidential operations, and the official
// one, which does not.
const CONFIDENTIAL_SPEC = specOf('devbox', 'cmpt', 'public.json')
const OFFICIAL_SPEC = specOf('official', 'public.json')

/** One confidential key on a Custody account. */
interface PurposeKey {
  purpose: string
  ledgerId: string
  publicKey: string
}

/** What a test can change about the fake Custody instance. */
interface Routes {
  spec?: unknown
  dryRun?: () => HttpResponse
  intentCreate?: () => HttpResponse

  /** Statuses the transaction's intent reports before it executes. */
  pendingStatuses?: string[]

  /** The status the key-provisioning intent reports. */
  provisioningStatus?: string

  /** The confidential keys on the account before the test starts. */
  keys?: PurposeKey[]

  /** The key Custody adds to the account once provisioning is proposed. */
  provisioned?: PurposeKey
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
  const keys = Array.from(routes.keys ?? [])
  const pending = Array.from(routes.pendingStatuses ?? [])
  const parse = (request: HttpRequest): Record<string, unknown> =>
    JSON.parse(request.body ?? '{}') as Record<string, unknown>
  // eslint-disable-next-line complexity -- a flat routing table
  return new FakeHttpPort((request: HttpRequest): HttpResponse => {
    const { url, method } = request
    if (url.includes('auth.example.com')) {
      return ok({ access_token: makeJwt({ exp: 9_999_999_999 }) })
    }
    if (url.includes('/api/OpenAPI')) {
      return ok(routes.spec ?? CONFIDENTIAL_SPEC)
    }
    if (url.endsWith('/v1/me')) {
      return ok(meBody(DOMAIN_ID, AUTHOR_USER_ID))
    }
    if (url.includes('/v1/ledgers')) {
      return ok(ledgersBody([{ id: LEDGER_ID, type: 'XRPL' }]))
    }
    if (url.includes('/intents/dry-run')) {
      recorded.dryRuns.push(parse(request))
      return (
        routes.dryRun ??
        ((): HttpResponse =>
          ok({
            success: true,
            type: 'v0_CreateTransactionOrder',
            result: { type: 'Success' },
            estimate: { type: 'XRPL' },
          }))
      )()
    }
    if (method === 'POST' && url.endsWith('/v1/intents')) {
      recorded.intents.push(parse(request))
      if (routes.provisioned !== undefined) {
        keys.push(routes.provisioned)
      }
      return (
        routes.intentCreate ?? ((): HttpResponse => ok({ requestId: 'req-1' }))
      )()
    }
    if (url.includes('/transactions')) {
      return ok({
        count: 1,
        items: [
          {
            id: 'tx-1',
            orderReference: { id: INTENT_ID, domainId: DOMAIN_ID },
            ledgerTransactionData: {
              ledgerStatus: 'Confirmed',
              failure: null,
              ledgerTransactionId: HASH,
              ledgerData: null,
            },
          },
        ],
      })
    }
    if (url.includes(`/intents/${INTENT_ID}`)) {
      return ok(intentBody(INTENT_ID, pending.shift() ?? 'Executed'))
    }
    if (url.includes('/intents/')) {
      return ok(
        intentBody('provisioning', routes.provisioningStatus ?? 'Executed'),
      )
    }
    if (url.includes('/addresses')) {
      return ok(
        addressesBody([
          {
            address: HOLDER,
            scope: 'External',
            ledgerId: LEDGER_ID,
            accountId: HOLDER_ID,
          },
        ]),
      )
    }
    if (url.endsWith(`/accounts/${HOLDER_ID}`)) {
      const body = apiAccountBody(HOLDER_ID, '') as {
        data: { providerDetails: Record<string, unknown> }
      }
      body.data.providerDetails.purposeKeys = keys
      return ok(body)
    }
    if (url.includes('/accounts')) {
      return ok(accountsBody([{ id: HOLDER_ID, ledgerId: LEDGER_ID }]))
    }
    throw new Error(`unexpected request: ${method} ${url}`)
  })
}

/** A custodian over the fake instance, with everything a test inspects. */
interface Harness {
  readonly custody: RippleCustody
  readonly recorded: Recorded
  readonly account: Account
  readonly context: SubmissionContext

  /** Build a submit request for an operation. */
  readonly request: (
    operation: ConfidentialOperation,
  ) => ConfidentialSubmitRequest
}

/**
 * Construct a RippleCustody over the fake instance.
 *
 * @param routes - Per-test overrides.
 * @param options - Construction overrides.
 * @param options.defaultDryRun - Pre-flight every write.
 * @param options.landed - The transaction the ledger reports as validated.
 * @returns The harness.
 */
async function makeHarness(
  routes: Routes = {},
  options: { defaultDryRun?: boolean; landed?: Record<string, unknown> } = {},
): Promise<Harness> {
  const recorded: Recorded = { dryRuns: [], intents: [] }
  const custody = await RippleCustody.create({
    gatewayUrl: 'https://custody.example.com',
    auth: {
      signingKey: SIGNING_KEY,
      tokenUrl: 'https://auth.example.com/token',
    },
    domainId: DOMAIN_ID,
    primary: HOLDER,
    defaultDryRun: options.defaultDryRun,
    defaultTimeoutMs: 50,
    http: buildHttp(routes, recorded),
  })
  const account: Account = {
    address: HOLDER,
    custodianRef: HOLDER_ID,
    ledgerId: LEDGER_ID,
    signer: custody,
  }
  const context: SubmissionContext = {
    account,
    ledger: fakeLedger(HASH, { txJson: options.landed }),
    idempotencyKey: INTENT_ID,
  }
  return {
    custody,
    recorded,
    account,
    context,
    request: (operation) => ({ operation, context }),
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
 * Read the XRPL operation out of a dry-run or intent body.
 *
 * @param body - The request body.
 * @returns The operation.
 */
function operationOf(body: Record<string, unknown>): Loose {
  return payloadOf(body).parameters.operation
}

const TOKEN = { type: 'MPTokenIssuanceId', issuanceId: ISSUANCE }
const BASE = { account: HOLDER, mptIssuanceID: ISSUANCE }

describe('RippleCustody.submitConfidential', () => {
  // Only the amount and the counterparty go to Custody: no key, no proof.
  it.each<[string, ConfidentialOperation, Record<string, unknown>]>([
    [
      'a conversion',
      { ...BASE, operation: 'convert', amount: BigInt(1000) },
      {
        type: 'ConfidentialMPTConvert',
        tokenIdentifier: TOKEN,
        amount: '1000',
      },
    ],
    [
      'a conversion back',
      { ...BASE, operation: 'convertBack', amount: BigInt(100) },
      {
        type: 'ConfidentialMPTConvertBack',
        tokenIdentifier: TOKEN,
        amount: '100',
      },
    ],
    [
      'a merge',
      { ...BASE, operation: 'mergeInbox' },
      { type: 'ConfidentialMPTMergeInbox', tokenIdentifier: TOKEN },
    ],
    [
      'a send',
      { ...BASE, operation: 'send', destination: OTHER, amount: BigInt(300) },
      {
        type: 'ConfidentialMPTSend',
        tokenIdentifier: TOKEN,
        destination: { type: 'Address', address: OTHER },
        amount: '300',
      },
    ],
    [
      'a clawback',
      { ...BASE, operation: 'clawback', holder: OTHER },
      {
        type: 'ConfidentialMPTClawback',
        tokenIdentifier: TOKEN,
        holder: { type: 'Address', address: OTHER },
      },
    ],
  ])(
    'proposes %s as Custody’s own operation',
    async (_name, operation, expected) => {
      const { custody, recorded, request } = await makeHarness()

      await custody.submitConfidential(request(operation))

      expect(recorded.intents).toHaveLength(1)
      const [intent] = recorded.intents
      expect(operationOf(intent)).toStrictEqual(expected)
      expect(payloadOf(intent)).toMatchObject({
        type: 'v0_CreateTransactionOrder',
        id: INTENT_ID,
        accountId: HOLDER_ID,
        ledgerId: LEDGER_ID,
      })
    },
  )

  it('returns the validated transaction, which carries what Custody worked out', async () => {
    const landed = {
      TransactionType: 'ConfidentialMPTClawback',
      Account: HOLDER,
      Holder: OTHER,
      MPTokenIssuanceID: ISSUANCE,
      MPTAmount: '700',
    }
    const { custody, request } = await makeHarness({}, { landed })

    const { result, transaction } = await custody.submitConfidential(
      request({ ...BASE, operation: 'clawback', holder: OTHER }),
    )

    expect(result).toMatchObject({
      source: 'custody',
      intentId: INTENT_ID,
      txHash: HASH,
    })
    expect(transaction).toStrictEqual(landed)
  })

  // A custom ledger port may answer in the earlier API shape, with the
  // transaction's fields beside its metadata.
  it('reads the validated transaction in the earlier response shape too', async () => {
    const landed = {
      TransactionType: 'ConfidentialMPTClawback',
      Account: HOLDER,
      MPTAmount: '700',
    }
    const { custody, context } = await makeHarness()
    const ledger = {
      ...fakeLedger(HASH),
      request: async <T>(): Promise<T> =>
        ({
          result: {
            ...landed,
            hash: HASH,
            validated: true,
            meta: { TransactionResult: 'tesSUCCESS' },
          },
        }) as unknown as T,
    }

    const { transaction } = await custody.submitConfidential({
      operation: { ...BASE, operation: 'clawback', holder: OTHER },
      context: { ...context, ledger },
    })

    expect(transaction).toMatchObject(landed)
  })

  it('reports no transaction when the ledger response carries none', async () => {
    const { custody, context } = await makeHarness()
    const ledger = {
      ...fakeLedger(HASH),
      request: async <T>(): Promise<T> =>
        ({
          result: {
            hash: HASH,
            validated: true,
            meta: { TransactionResult: 'tesSUCCESS' },
          },
        }) as unknown as TxResponse as T,
    }

    const { transaction } = await custody.submitConfidential({
      operation: { ...BASE, operation: 'mergeInbox' },
      context: { ...context, ledger },
    })

    expect(transaction).toBeUndefined()
  })

  // Custody builds the proof before it signs, so these take longer than the
  // default wait allows for. The harness's default is 50 ms.
  it('waits longer than the default for a confidential transaction', async () => {
    const { custody, request } = await makeHarness({
      pendingStatuses: ['Open'],
    })

    const { result } = await custody.submitConfidential(
      request({ ...BASE, operation: 'convert', amount: BigInt(5) }),
    )

    expect(result.txHash).toBe(HASH)
  })

  it('names a sponsor in the order, for Custody to add to the transaction', async () => {
    const { custody, recorded, request } = await makeHarness()

    await custody.submitConfidential({
      ...request({ ...BASE, operation: 'mergeInbox' }),
      sponsorship: { sponsor: OTHER, flags: 1 },
    })

    expect(payloadOf(recorded.intents[0])).toMatchObject({
      parameters: {
        sponsorship: {
          sponsor: { type: 'Address', address: OTHER },
          flags: ['spfSponsorFee'],
        },
      },
    })
  })

  it('refuses a sponsor on a release without sponsorship, before proposing', async () => {
    // The confidential release, with its sponsorship operations taken out.
    const spec = structuredClone(CONFIDENTIAL_SPEC) as {
      components: {
        schemas: Record<
          string,
          { discriminator?: { mapping?: Record<string, string> } }
        >
      }
    }
    const mapping =
      spec.components.schemas.Core_XrplOperation.discriminator?.mapping ?? {}
    delete mapping.SponsorshipSetAsSponsor
    delete mapping.SponsorshipSetAsSponsee
    const { custody, recorded, request } = await makeHarness({ spec })

    await expect(
      custody.submitConfidential({
        ...request({ ...BASE, operation: 'mergeInbox' }),
        sponsorship: { sponsor: OTHER, flags: 1 },
      }),
    ).rejects.toBeInstanceOf(UnsupportedInVersionError)
    expect(recorded.intents).toHaveLength(0)
    expect(recorded.dryRuns).toHaveLength(0)
  })

  it('names the sponsor in the dry-run order too', async () => {
    const { custody, recorded, request } = await makeHarness(
      {},
      { defaultDryRun: true },
    )

    await custody.submitConfidential({
      ...request({ ...BASE, operation: 'mergeInbox' }),
      sponsorship: { sponsor: OTHER, flags: 1 },
    })

    expect(recorded.dryRuns).toHaveLength(1)
    expect(JSON.stringify(recorded.dryRuns[0])).toContain('"spfSponsorFee"')
    expect(payloadOf(recorded.intents[0])).toMatchObject({
      parameters: { sponsorship: { flags: ['spfSponsorFee'] } },
    })
  })

  it('describes the operation for an approver', async () => {
    const { custody, recorded, request } = await makeHarness()

    await custody.submitConfidential(
      request({
        ...BASE,
        operation: 'send',
        destination: OTHER,
        amount: BigInt(300),
      }),
    )

    expect((recorded.intents[0].request as Loose).customProperties).toEqual({
      transactionType: 'ConfidentialMPTSend',
      account: HOLDER,
      mptIssuanceId: ISSUANCE,
      amount: `300 (MPT ${ISSUANCE})`,
      destination: OTHER,
    })
  })

  it('refuses a destination tag, which Custody’s operation cannot carry', async () => {
    const { custody, recorded, request } = await makeHarness()

    await expect(
      custody.submitConfidential(
        request({
          ...BASE,
          operation: 'send',
          destination: OTHER,
          amount: BigInt(1),
          destinationTag: 7,
        }),
      ),
    ).rejects.toThrow(SignerCapabilityError)
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses up front on a release without confidential operations', async () => {
    const { custody, recorded, request } = await makeHarness({
      spec: OFFICIAL_SPEC,
    })

    await expect(
      custody.submitConfidential(request({ ...BASE, operation: 'mergeInbox' })),
    ).rejects.toThrow(UnsupportedInVersionError)
    expect(recorded.intents).toHaveLength(0)
  })

  it('checks an operation without sending anything', async () => {
    const capable = await makeHarness()
    const send: ConfidentialOperation = {
      ...BASE,
      operation: 'send',
      destination: OTHER,
      amount: BigInt(1),
    }

    expect(() => {
      capable.custody.checkConfidential(send)
    }).not.toThrow()
    expect(() => {
      capable.custody.checkConfidential({ ...send, destinationTag: 7 })
    }).toThrow(SignerCapabilityError)

    const official = await makeHarness({ spec: OFFICIAL_SPEC })
    expect(() => {
      official.custody.checkConfidential(send)
    }).toThrow(UnsupportedInVersionError)
    expect(capable.recorded.intents).toHaveLength(0)
    expect(capable.recorded.dryRuns).toHaveLength(0)
  })

  it('resolves the existing intent when the key was already used', async () => {
    const { custody, request } = await makeHarness({
      intentCreate: () => status(409, { reason: 'Conflict' }),
    })

    const { result } = await custody.submitConfidential(
      request({ ...BASE, operation: 'mergeInbox' }),
    )

    expect(result.intentId).toBe(INTENT_ID)
  })

  it('pre-flights the operation when dry-run is on, and stops if it fails', async () => {
    const passing = await makeHarness({}, { defaultDryRun: true })
    await passing.custody.submitConfidential(
      passing.request({ ...BASE, operation: 'convert', amount: BigInt(5) }),
    )
    expect(passing.recorded.dryRuns).toHaveLength(1)
    expect(operationOf(passing.recorded.dryRuns[0])).toMatchObject({
      type: 'ConfidentialMPTConvert',
      amount: '5',
    })
    expect(passing.recorded.intents).toHaveLength(1)

    const failing = await makeHarness(
      {
        dryRun: () =>
          ok({
            success: false,
            type: 'v0_CreateTransactionOrder',
            errors: ['insufficient balance'],
          }),
      },
      { defaultDryRun: true },
    )
    await expect(
      failing.custody.submitConfidential(
        failing.request({ ...BASE, operation: 'convert', amount: BigInt(5) }),
      ),
    ).rejects.toThrow(DryRunFailedError)
    expect(failing.recorded.intents).toHaveLength(0)
  })
})

describe('RippleCustody confidential keys', () => {
  it('reads the account’s key for its ledger, in the ledger’s hex form', async () => {
    const { custody, account } = await makeHarness({
      keys: [
        { purpose: 'ElGamal', ledgerId: 'another-ledger', publicKey: 'AAAA' },
        { purpose: 'ElGamal', ledgerId: LEDGER_ID, publicKey: KEY_BASE64 },
      ],
    })

    expect(await custody.confidentialPublicKey(account)).toBe(KEY_HEX)
  })

  it('reports no key for an account Custody holds none for', async () => {
    const { custody, account } = await makeHarness()

    expect(await custody.confidentialPublicKey(account)).toBeUndefined()
  })

  // "No key yet" would send the caller off to create one, which such a
  // release cannot do either.
  it('refuses to look for a key on a release that holds none', async () => {
    const { custody, account } = await makeHarness({ spec: OFFICIAL_SPEC })

    await expect(custody.confidentialPublicKey(account)).rejects.toThrow(
      UnsupportedInVersionError,
    )
  })

  it('refuses a key of the wrong length', async () => {
    const { custody, account } = await makeHarness({
      keys: [{ purpose: 'ElGamal', ledgerId: LEDGER_ID, publicKey: 'AAAA' }],
    })

    await expect(custody.confidentialPublicKey(account)).rejects.toThrow(
      ConfidentialKeyError,
    )
  })

  it('returns the key an account already has without proposing anything', async () => {
    const { custody, account, recorded } = await makeHarness({
      keys: [
        { purpose: 'ElGamal', ledgerId: LEDGER_ID, publicKey: KEY_BASE64 },
      ],
    })

    expect(await custody.provisionConfidentialKey(account)).toBe(KEY_HEX)
    expect(recorded.intents).toHaveLength(0)
  })

  it('provisions a key through a governed intent and returns its public half', async () => {
    const { custody, account, recorded } = await makeHarness({
      provisioned: {
        purpose: 'ElGamal',
        ledgerId: LEDGER_ID,
        publicKey: KEY_BASE64,
      },
    })

    expect(await custody.provisionConfidentialKey(account)).toBe(KEY_HEX)
    expect(recorded.intents).toHaveLength(1)
    expect(payloadOf(recorded.intents[0])).toStrictEqual({
      type: 'v0_ProvisionElGamalKeyPair',
      accountId: HOLDER_ID,
      ledgerId: LEDGER_ID,
    })
  })

  it('reports a rejected provisioning intent', async () => {
    const { custody, account } = await makeHarness({
      provisioningStatus: 'Rejected',
    })

    await expect(custody.provisionConfidentialKey(account)).rejects.toThrow(
      IntentValidationError,
    )
  })

  it('says so when the intent executed and the key has not appeared', async () => {
    const { custody, account } = await makeHarness()

    await expect(custody.provisionConfidentialKey(account)).rejects.toThrow(
      ConfidentialKeyError,
    )
  })

  it('refuses to provision on a release that cannot', async () => {
    const { custody, account, recorded } = await makeHarness({
      spec: OFFICIAL_SPEC,
    })

    await expect(custody.provisionConfidentialKey(account)).rejects.toThrow(
      UnsupportedInVersionError,
    )
    expect(recorded.intents).toHaveLength(0)
  })
})

describe('RippleCustody token setup for confidential balances', () => {
  const registration: Transaction = {
    TransactionType: 'MPTokenIssuanceSet',
    Account: HOLDER,
    MPTokenIssuanceID: ISSUANCE,
    IssuerEncryptionKey: KEY_HEX,
    AuditorEncryptionKey: AUDITOR_HEX,
  }

  it('registers the encryption keys in Custody’s base64 form', async () => {
    const { custody, recorded, context } = await makeHarness()

    await custody.submitAndWait(registration, context)

    expect(operationOf(recorded.intents[0])).toStrictEqual({
      type: 'MPTokenIssuanceSet',
      tokenIdentifier: TOKEN,
      flags: [],
      mutableFlags: [],
      issuerEncryptionKey: KEY_BASE64,
      auditorEncryptionKey: Buffer.from(AUDITOR_HEX, 'hex').toString('base64'),
    })
  })

  it('creates a token that allows confidential balances', async () => {
    const { custody, recorded, context } = await makeHarness()

    await custody.submitAndWait(
      {
        TransactionType: 'MPTokenIssuanceCreate',
        Account: HOLDER,
        Flags:
          MPTokenIssuanceCreateFlags.tfMPTCanTransfer |
          MPTokenIssuanceCreateFlags.tfMPTCanHoldConfidentialBalance,
      },
      context,
    )

    // Custody re-emits the list in its own order before it checks the
    // signature, with this flag first.
    expect(operationOf(recorded.intents[0]).flags).toStrictEqual([
      'tfMPTCanConfidentialAmount',
      'tfMPTCanTransfer',
    ])
  })

  it('refuses to turn confidential balances on for an existing token', async () => {
    const { custody, recorded, context } = await makeHarness()

    await expect(
      custody.submitAndWait(
        {
          ...registration,
          Flags: MPTokenIssuanceSetFlags.tfMPTSetCanHoldConfidentialBalance,
        },
        context,
      ),
    ).rejects.toThrow(/cannot turn confidential balances on/u)
    expect(recorded.intents).toHaveLength(0)
  })

  it('refuses the confidential settings on a release that would drop them', async () => {
    const { custody, recorded, context } = await makeHarness({
      spec: OFFICIAL_SPEC,
    })

    await expect(custody.submitAndWait(registration, context)).rejects.toThrow(
      UnsupportedInVersionError,
    )
    expect(recorded.intents).toHaveLength(0)
  })

  const lock: Transaction = {
    TransactionType: 'MPTokenIssuanceSet',
    Account: HOLDER,
    MPTokenIssuanceID: ISSUANCE,
    Holder: OTHER,
    Flags: MPTokenIssuanceSetFlags.tfMPTLock,
  }

  it('still locks a holder on a release without confidential operations', async () => {
    const { custody, recorded, context } = await makeHarness({
      spec: OFFICIAL_SPEC,
    })

    await custody.submitAndWait(lock, context)

    const operation = operationOf(recorded.intents[0])
    expect(operation).toMatchObject({
      type: 'MPTokenIssuanceSet',
      flags: ['tfMPTLock'],
    })
    // Such a release does not know the list, so it is not sent one.
    expect(operation).not.toHaveProperty('mutableFlags')
  })

  // A release with the confidential operations requires the list on every
  // MPTokenIssuanceSet, a plain lock included.
  it('sends the list a release with confidential operations requires on a lock', async () => {
    const { custody, recorded, context } = await makeHarness()

    await custody.submitAndWait(lock, context)

    expect(operationOf(recorded.intents[0])).toMatchObject({
      type: 'MPTokenIssuanceSet',
      flags: ['tfMPTLock'],
      mutableFlags: [],
    })
  })
})

// The checks above call the custodian directly. These go through the client,
// where a refusal has to arrive before a merge is proposed ahead of it.
describe('confidential token methods on a Ripple Custody account', () => {
  const HELD_KEY = deriveConfidentialKeypair().publicKey

  /**
   * Build a client whose Custody account holds the token with a confidential
   * balance, and whose other holder, bob, can receive one.
   *
   * @param routes - Per-test overrides of the fake Custody instance.
   * @returns The world and the Custody harness.
   */
  async function custodyWorld(
    routes: Routes = {},
  ): Promise<{ world: ConfidentialWorld; harness: Harness }> {
    const harness = await makeHarness({
      keys: [
        {
          purpose: 'ElGamal',
          ledgerId: LEDGER_ID,
          publicKey: Buffer.from(HELD_KEY, 'hex').toString('base64'),
        },
      ],
      ...routes,
    })
    const world = await confidentialWorld({ extraSigners: [harness.custody] })
    world.ledger.holdings.set(HOLDER, {
      MPTokenIssuanceID: world.mptIssuanceId,
      Flags: 0,
      MPTAmount: '100000',
    })
    await setConfidentialBalance(world, HOLDER, {
      spending: BigInt(500),
      inbox: BigInt(200),
      publicKey: HELD_KEY,
    })
    await setConfidentialBalance(world, world.bob, {
      spending: BigInt(0),
      inbox: BigInt(0),
    })
    return { world, harness }
  }

  it('says the release has no confidential operations, not that a key is missing', async () => {
    const { world, harness } = await custodyWorld({ spec: OFFICIAL_SPEC })

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: HOLDER },
      ),
    ).rejects.toThrow(UnsupportedInVersionError)
    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1') },
        { from: HOLDER },
      ),
    ).rejects.toThrow(UnsupportedInVersionError)
    expect(harness.recorded.intents).toHaveLength(0)
  })

  it('refuses a destination tag before the merge is proposed', async () => {
    const { world, harness } = await custodyWorld()

    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1'), destinationTag: 7 },
        { from: HOLDER },
      ),
    ).rejects.toThrow(SignerCapabilityError)
    expect(harness.recorded.intents).toHaveLength(0)
  })
})

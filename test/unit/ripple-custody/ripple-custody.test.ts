import { createPrivateKey, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { p256 } from '@noble/curves/p256'
import canonicalizeImport from 'canonicalize'
import { Wallet } from 'xrpl'
import type { OfferCancel, Payment, TxResponse } from 'xrpl'

import type { CustodyProposePayload } from '../../../src/custodians/ripple/api-types.js'
import type {
  CustodySignContext,
  CustodySignerPort,
} from '../../../src/custodians/ripple/auth/signer-port.js'
import { RippleCustody } from '../../../src/custodians/ripple/ripple-custody.js'
import type {
  HttpRequest,
  HttpResponse,
} from '../../../src/custodians/ripple/transport/http-port.js'
import type { CustodyApiVersion } from '../../../src/custodians/ripple/versioning/capabilities.js'
import type { PartyRefs, SubmissionContext } from '../../../src/domain/index.js'
import {
  AccountNotFoundError,
  CustodyAuthError,
  DryRunFailedError,
  IntentPendingError,
  IntentValidationError,
  PartyMismatchError,
  SignerCapabilityError,
  SimpleXRPLError,
  UnsupportedInVersionError,
  XrpldSubmitError,
} from '../../../src/errors.js'
import { generateTestKey, makeJwt } from '../custody-auth/test-utils.js'
import {
  accountsBody,
  addressesBody,
  ledgersBody,
} from '../custody-discovery/test-utils.js'
import type { FakeLedger } from '../pipeline/fake-ledger.js'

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

const PRIMARY_ADDRESS = Wallet.generate().classicAddress
const ACCOUNT_ID = 'acc-1'
const TAKER = Wallet.generate().classicAddress

/** Wire-level endpoint responders; a test overrides just the ones it cares about. */
interface Routes {
  me?: () => HttpResponse
  accounts?: () => HttpResponse
  account?: () => HttpResponse
  intentCreate?: (body: unknown) => HttpResponse
  intentGet?: () => HttpResponse
  transactions?: () => HttpResponse
  manifestGet?: () => HttpResponse
  dryRun?: (body: unknown) => HttpResponse
  openApi?: () => HttpResponse
  endpoint?: () => HttpResponse
}

/**
 * The instance's OpenAPI document version detection reads: by default the
 * vendored spec, so the custodian resolves the version the SDK is built against.
 */
const VENDORED_SPEC = readFileSync(
  join(process.cwd(), 'openapi', 'custody', 'official', 'public.json'),
  'utf8',
)

/**
 * A one-item transactions collection linking a Confirmed on-ledger transaction
 * to the submitted intent — the default the native submit path polls for.
 *
 * @param hash - The on-ledger transaction hash to report.
 * @returns A `Core_TransactionsCollection`-shaped body.
 */
function confirmedTxCollection(hash = 'FAKEHASH'): Record<string, unknown> {
  return {
    count: 1,
    items: [
      {
        id: 'tx-1',
        orderReference: { id: 'intent-1', domainId: DOMAIN_ID },
        ledgerTransactionData: {
          ledgerStatus: 'Confirmed',
          ledgerTransactionId: hash,
          ledgerData: null,
        },
      },
    ],
  }
}

/** One routing rule: matches a request, then produces its response. */
interface Route {
  readonly test: (request: HttpRequest) => boolean
  readonly respond: (request: HttpRequest) => HttpResponse
}

/**
 * Build the ordered routing table for one set of endpoint overrides. Kept as
 * a table (rather than an if/else chain) so each endpoint's match + default
 * response stays a single, independently readable entry.
 *
 * @param routes - Per-endpoint overrides.
 * @returns The ordered routes; the first match wins.
 */
function buildRoutes(routes: Routes): Route[] {
  return [
    {
      test: (request): boolean => request.url.includes('auth.example.com'),
      respond: (): HttpResponse =>
        ok({ access_token: makeJwt({ exp: 9_999_999_999 }) }),
    },
    {
      test: (request): boolean => request.url.includes('/api/OpenAPI'),
      respond: (): HttpResponse =>
        (
          routes.openApi ?? ((): HttpResponse => ok(JSON.parse(VENDORED_SPEC)))
        )(),
    },
    {
      test: (request): boolean => request.url.endsWith('/v1/me'),
      respond: (): HttpResponse =>
        (
          routes.me ??
          ((): HttpResponse => ok(meBody(DOMAIN_ID, AUTHOR_USER_ID)))
        )(),
    },
    {
      test: (request): boolean => request.url.includes('/endpoints/'),
      respond: (): HttpResponse =>
        (routes.endpoint ?? ((): HttpResponse => status(404, {})))(),
    },
    {
      test: (request): boolean => request.url.includes('/v1/ledgers'),
      respond: (): HttpResponse =>
        ok(ledgersBody([{ id: 'xrpl-1', type: 'XRPL' }])),
    },
    {
      test: (request): boolean => request.url.includes('/intents/dry-run'),
      respond: (request): HttpResponse =>
        (
          routes.dryRun ??
          ((): HttpResponse =>
            ok({ success: true, type: 'v0_CreateTransactionOrder' }))
        )(JSON.parse(request.body ?? '{}')),
    },
    {
      test: (request): boolean =>
        request.method === 'POST' && request.url.endsWith('/v1/intents'),
      respond: (request): HttpResponse =>
        (
          routes.intentCreate ??
          ((): HttpResponse => ok({ requestId: 'req-1' }))
        )(JSON.parse(request.body ?? '{}')),
    },
    {
      test: (request): boolean => request.url.includes('/transactions'),
      respond: (): HttpResponse =>
        (
          routes.transactions ??
          ((): HttpResponse => ok(confirmedTxCollection()))
        )(),
    },
    {
      test: (request): boolean =>
        request.url.includes('/intents/') &&
        !request.url.includes('/intents/dry-run'),
      respond: (): HttpResponse =>
        (
          routes.intentGet ??
          ((): HttpResponse => ok(intentBody('intent-1', 'Executed')))
        )(),
    },
    {
      test: (request): boolean => request.url.includes('/manifests/'),
      respond: (): HttpResponse =>
        (
          routes.manifestGet ??
          ((): HttpResponse =>
            ok(
              apiManifestBody(
                'intent-1',
                Buffer.from('sig').toString('base64'),
              ),
            ))
        )(),
    },
    {
      test: (request): boolean => request.url.includes('/addresses'),
      respond: (): HttpResponse =>
        ok(
          addressesBody([
            {
              address: PRIMARY_ADDRESS,
              scope: 'External',
              ledgerId: 'xrpl-1',
              accountId: ACCOUNT_ID,
            },
          ]),
        ),
    },
    {
      test: (request): boolean =>
        request.url.endsWith(`/accounts/${ACCOUNT_ID}`),
      respond: (): HttpResponse =>
        (
          routes.account ??
          ((): HttpResponse =>
            ok(
              apiAccountBody(
                ACCOUNT_ID,
                // A key already in XRPL's compressed form.
                Buffer.from(`02${'11'.repeat(32)}`, 'hex').toString('base64'),
              ),
            ))
        )(),
    },
    {
      test: (request): boolean => request.url.includes('/accounts'),
      respond: (): HttpResponse =>
        (
          routes.accounts ??
          ((): HttpResponse =>
            ok(accountsBody([{ id: ACCOUNT_ID, ledgerId: 'xrpl-1' }])))
        )(),
    },
  ]
}

/**
 * Build a fake Custody transport covering the full discovery + submission
 * surface `RippleCustody` depends on, with sensible one-account defaults.
 *
 * @param routes - Per-endpoint overrides.
 * @returns The fake port and its recorded requests.
 */
function buildHttp(routes: Routes = {}): FakeHttpPort {
  const table = buildRoutes(routes)
  return new FakeHttpPort((request: HttpRequest) => {
    const route = table.find((entry) => entry.test(request))
    if (route === undefined) {
      throw new Error(`unexpected request: ${request.method} ${request.url}`)
    }
    return route.respond(request)
  })
}

/**
 * Construct a RippleCustody wired to the given routes.
 *
 * @param routes - Per-endpoint overrides.
 * @param options - Construction overrides.
 * @param options.allowRawSigning - Enable the raw-signing fallback.
 * @param options.defaultDryRun - Pre-flight every write through dry-run.
 * @param options.apiVersion - Pin the Custody version instead of detecting it.
 * @param options.autoDetectVersion - Detect the version from the instance.
 * @returns The ready custodian and the underlying fake port.
 */
async function makeCustody(
  routes: Routes = {},
  options: {
    allowRawSigning?: boolean
    defaultDryRun?: boolean
    apiVersion?: CustodyApiVersion
    autoDetectVersion?: boolean
  } = {},
): Promise<{ custody: RippleCustody; http: FakeHttpPort }> {
  const http = buildHttp(routes)
  const custody = await RippleCustody.create({
    gatewayUrl: 'https://custody.example.com',
    auth: {
      signingKey: SIGNING_KEY,
      tokenUrl: 'https://auth.example.com/token',
    },
    domainId: DOMAIN_ID,
    primary: PRIMARY_ADDRESS,
    allowRawSigning: options.allowRawSigning,
    defaultDryRun: options.defaultDryRun,
    apiVersion: options.apiVersion,
    autoDetectVersion: options.autoDetectVersion,
    http,
  })
  return { custody, http }
}

function makeContext(
  custody: RippleCustody,
  overrides: Partial<SubmissionContext> = {},
): SubmissionContext {
  const ledger = fakeLedger()
  return {
    account: {
      address: PRIMARY_ADDRESS,
      custodianRef: ACCOUNT_ID,
      signer: custody,
    },
    ledger,
    ...overrides,
  }
}

const PAYMENT_TX: Payment = {
  TransactionType: 'Payment',
  Account: PRIMARY_ADDRESS,
  Destination: TAKER,
  Amount: '1000000',
}

const OFFER_CANCEL_TX: OfferCancel = {
  TransactionType: 'OfferCancel',
  Account: PRIMARY_ADDRESS,
  OfferSequence: 1,
}

describe('RippleCustody.create', () => {
  it('resolves the author user id for the configured domain and discovers accounts', async () => {
    const { custody } = await makeCustody()

    expect(custody.primary).toEqual({ address: PRIMARY_ADDRESS })
    await expect(custody.listAccounts()).resolves.toEqual([
      {
        address: PRIMARY_ADDRESS,
        alias: '',
        custodianRef: ACCOUNT_ID,
        ledgerId: 'xrpl-1',
        networkId: 0,
        signer: custody,
      },
    ])
  })

  it('exposes the Custody domain as its tenant id, so two signers on one domain collide', async () => {
    const { custody } = await makeCustody()

    expect(custody.tenantId).toBe(DOMAIN_ID)
  })

  it('throws CustodyAuthError when the domain is not among /v1/me domains', async () => {
    await expect(
      makeCustody({
        me: () => ok(meBody('some-other-domain', AUTHOR_USER_ID)),
      }),
    ).rejects.toThrow(CustodyAuthError)
  })

  it('throws AccountNotFoundError when the primary was not discovered', async () => {
    const http = buildHttp({
      accounts: () => ok(accountsBody([])),
    })
    await expect(
      RippleCustody.create({
        gatewayUrl: 'https://custody.example.com',
        auth: {
          signingKey: SIGNING_KEY,
          tokenUrl: 'https://auth.example.com/token',
        },
        domainId: DOMAIN_ID,
        primary: PRIMARY_ADDRESS,
        http,
      }),
    ).rejects.toThrow(AccountNotFoundError)
  })
})

describe('RippleCustody.capabilities', () => {
  it('reports the native transactor set and the configured allowRawSigning', async () => {
    const { custody: withoutRaw } = await makeCustody()
    expect(withoutRaw.capabilities().allowRaw).toBe(false)
    expect(withoutRaw.capabilities().nativeOps.has('Payment')).toBe(true)

    const { custody: withRaw } = await makeCustody(
      {},
      { allowRawSigning: true },
    )
    expect(withRaw.capabilities().allowRaw).toBe(true)
  })
})

describe('RippleCustody.sign', () => {
  it('throws SignerCapabilityError for a native transactor', async () => {
    const { custody } = await makeCustody({}, { allowRawSigning: true })
    await expect(
      custody.sign(PAYMENT_TX, makeContext(custody)),
    ).rejects.toThrow(SignerCapabilityError)
  })

  it('throws SignerCapabilityError when raw signing is disabled', async () => {
    const { custody } = await makeCustody()
    await expect(
      custody.sign(OFFER_CANCEL_TX, makeContext(custody)),
    ).rejects.toThrow(SignerCapabilityError)
  })

  it('signs a non-native transactor end to end via the manifest path', async () => {
    const { custody, http } = await makeCustody({}, { allowRawSigning: true })

    const envelope = await custody.sign(OFFER_CANCEL_TX, makeContext(custody))

    expect(envelope.txBlob).toBeTruthy()
    expect(envelope.hash).toBeTruthy()
    const posted = http.requests.find(
      (request) =>
        request.method === 'POST' && request.url.endsWith('/v1/intents'),
    )
    expect(posted).toBeDefined()
    const body = JSON.parse(posted?.body ?? '{}') as {
      request: { payload: { type: string } }
    }
    expect(body.request.payload.type).toBe('v0_SignManifest')
  })

  it.each([
    ['is not recorded yet', (): HttpResponse => status(404, {})],
    [
      'has no signature yet',
      (): HttpResponse => {
        const body = apiManifestBody('intent-1', '')
        return ok({ ...body, data: { ...(body.data as object), value: null } })
      },
    ],
  ])('waits for the vault when the manifest %s', async (_case, notReady) => {
    let reads = 0
    const { custody } = await makeCustody(
      {
        manifestGet() {
          reads += 1
          return reads === 1
            ? notReady()
            : ok(
                apiManifestBody(
                  'intent-1',
                  Buffer.from('sig').toString('base64'),
                ),
              )
        },
      },
      { allowRawSigning: true },
    )

    const envelope = await custody.sign(OFFER_CANCEL_TX, makeContext(custody))

    expect(reads).toBe(2)
    expect(envelope.txBlob).toBeTruthy()
  })

  it('reports the manifest as pending when the signature does not arrive in time', async () => {
    const { custody } = await makeCustody(
      { manifestGet: () => status(404, {}) },
      { allowRawSigning: true },
    )

    await expect(
      custody.sign(OFFER_CANCEL_TX, makeContext(custody, { timeoutMs: 1 })),
    ).rejects.toThrow(IntentPendingError)
  })

  it('spends one time budget across the intent wait and the signature wait', async () => {
    jest.useFakeTimers()
    try {
      let intentReads = 0
      const { custody } = await makeCustody(
        {
          // Executed on the third read, three seconds in.
          intentGet() {
            intentReads += 1
            return ok(
              intentBody('intent-1', intentReads < 3 ? 'Open' : 'Executed'),
            )
          },
          manifestGet: () => status(404, {}),
        },
        { allowRawSigning: true },
      )

      let error: unknown
      const settled = custody
        .sign(OFFER_CANCEL_TX, makeContext(custody, { timeoutMs: 4000 }))
        .catch((caught: unknown) => {
          error = caught
        })
      // The whole budget and no more: a signature wait with a budget of its
      // own would still be running.
      await jest.advanceTimersByTimeAsync(4000)
      await settled

      expect(error).toBeInstanceOf(IntentPendingError)
    } finally {
      jest.useRealTimers()
    }
  })

  it('runs a dry-run before the real intent, and skips submission on failure', async () => {
    const { custody, http } = await makeCustody(
      {
        dryRun: () =>
          ok({ success: false, errors: ['nope'], type: 'v0_SignManifest' }),
      },
      { allowRawSigning: true },
    )

    const signing = custody.sign(
      OFFER_CANCEL_TX,
      makeContext(custody, { dryRun: true }),
    )
    await expect(signing).rejects.toThrow(IntentValidationError)
    await expect(signing).rejects.toBeInstanceOf(DryRunFailedError)
    await expect(signing).rejects.toMatchObject({
      response: { success: false, errors: ['nope'] },
    })

    expect(
      http.requests.some(
        (request) =>
          request.method === 'POST' && request.url.endsWith('/v1/intents'),
      ),
    ).toBe(false)
  })
})

describe('RippleCustody.submitAndWait', () => {
  it('submits a native transactor as a governed intent, confirms on-chain, and returns the on-ledger hash', async () => {
    const { custody, http } = await makeCustody()

    const result = await custody.submitAndWait(PAYMENT_TX, makeContext(custody))

    expect(result.source).toBe('custody')
    expect(result.intentId).toBeTruthy()
    // Success now carries the real on-ledger hash, not just the executed intent.
    expect(result.txHash).toBe('FAKEHASH')
    expect(
      http.requests.some(
        (request) =>
          request.method === 'POST' && request.url.endsWith('/v1/intents'),
      ),
    ).toBe(true)
    // It drove past the governance intent to the on-chain transaction layer.
    expect(
      http.requests.some((request) => request.url.includes('/transactions')),
    ).toBe(true)
  })

  it('throws XrpldSubmitError when a native transactor lands on-ledger with a tec', async () => {
    // Custody confirms the transaction on-chain, but the ledger reports a tec:
    // on-ledger, fee burned, intent not achieved — never a success.
    const { custody } = await makeCustody()
    const ledger = fakeLedger('FAKEHASH', { txResult: 'tecUNFUNDED_PAYMENT' })

    await expect(
      custody.submitAndWait(PAYMENT_TX, makeContext(custody, { ledger })),
    ).rejects.toBeInstanceOf(XrpldSubmitError)
  })

  it('throws IntentPendingError when the on-chain transaction never confirms', async () => {
    // The intent executed, but the linked transaction stays in flight: an
    // indeterminate outcome, surfaced as pending rather than success.
    const { custody } = await makeCustody({
      transactions: () =>
        ok({
          count: 1,
          items: [
            {
              id: 'tx-1',
              orderReference: { id: 'intent-1', domainId: DOMAIN_ID },
              ledgerTransactionData: {
                ledgerStatus: 'Detected',
                ledgerTransactionId: '',
                ledgerData: null,
              },
            },
          ],
        }),
    })

    await expect(
      custody.submitAndWait(
        PAYMENT_TX,
        makeContext(custody, { timeoutMs: 500 }),
      ),
    ).rejects.toBeInstanceOf(IntentPendingError)
  })

  it('throws IntentValidationError when the native intent is rejected', async () => {
    const { custody } = await makeCustody({
      intentGet: () =>
        ok(
          intentBody('intent-1', 'Rejected', {
            code: 'PolicyRejected',
            message: 'no',
          }),
        ),
    })

    await expect(
      custody.submitAndWait(PAYMENT_TX, makeContext(custody)),
    ).rejects.toThrow(IntentValidationError)
  })

  it('signs and submits a non-native transactor through the raw path, returning a xrpld result', async () => {
    const { custody } = await makeCustody({}, { allowRawSigning: true })
    const ledger = fakeLedger('RAWHASH')

    const result = await custody.submitAndWait(
      OFFER_CANCEL_TX,
      makeContext(custody, { ledger }),
    )

    expect(result).toMatchObject({ source: 'xrpld', txHash: 'RAWHASH' })
    expect(ledger.submitted).toHaveLength(1)
  })

  it('surfaces a non-tesSUCCESS engine result from the raw path as XrpldSubmitError', async () => {
    const { custody } = await makeCustody({}, { allowRawSigning: true })
    const failing: FakeLedger = {
      ...fakeLedger(),
      submitAndWait: async (): Promise<TxResponse> =>
        ({
          result: { hash: 'H', meta: { TransactionResult: 'tecNO_LINE' } },
        }) as unknown as TxResponse,
    }

    await expect(
      custody.submitAndWait(
        OFFER_CANCEL_TX,
        makeContext(custody, { ledger: failing }),
      ),
    ).rejects.toBeInstanceOf(XrpldSubmitError)
  })

  it('absorbs a 409 on the intent POST and resolves the existing intent (same-key re-drive)', async () => {
    // Re-driving an already-accepted idempotency key: Custody returns 409, and
    // the SDK observes the existing (Executed) intent rather than throwing.
    const { custody } = await makeCustody({
      intentCreate: () => status(409, { message: 'intent already exists' }),
    })

    const result = await custody.submitAndWait(PAYMENT_TX, makeContext(custody))

    expect(result.source).toBe('custody')
    expect(result.intentId).toBeTruthy()
  })

  it('re-throws a non-409 error from the intent POST', async () => {
    const { custody } = await makeCustody({
      intentCreate: () => status(500, { message: 'boom' }),
    })

    await expect(
      custody.submitAndWait(PAYMENT_TX, makeContext(custody)),
    ).rejects.toThrow(SimpleXRPLError)
  })

  it('throws IntentPendingError when the native intent never reaches a terminal state', async () => {
    jest.useFakeTimers()
    try {
      const { custody } = await makeCustody({
        intentGet: () => ok(intentBody('intent-1', 'Open')),
      })

      let error: unknown
      const settled = custody
        .submitAndWait(PAYMENT_TX, makeContext(custody, { timeoutMs: 500 }))
        .catch((caught: unknown) => {
          error = caught
        })
      await jest.advanceTimersByTimeAsync(2000)
      await settled

      expect(error).toBeInstanceOf(IntentPendingError)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('RippleCustody party references', () => {
  /**
   * The operation of the transaction order the custodian posted.
   *
   * @param http - The fake transport.
   * @returns The posted intent's XRPL operation.
   */
  function postedOperation(http: FakeHttpPort): Record<string, unknown> {
    const post = http.requests.find(
      (request) =>
        request.method === 'POST' && request.url.endsWith('/v1/intents'),
    )
    const body = JSON.parse(post?.body ?? '{}') as {
      request: {
        payload: { parameters: { operation: Record<string, unknown> } }
      }
    }
    return body.request.payload.parameters.operation
  }

  const ENDPOINT_REFS: PartyRefs = {
    Destination: { ref: { endpointId: 'endpoint-1' }, address: TAKER },
  }

  /**
   * A ledger whose `tx` lookup returns the given transaction as landed.
   *
   * @param txJson - The landed transaction's fields.
   * @returns The fake ledger.
   */
  function landedAs(txJson: Record<string, unknown>): FakeLedger {
    return fakeLedger('FAKEHASH', { txJson })
  }

  it('names the endpoint an address was resolved from in the posted intent', async () => {
    const { custody, http } = await makeCustody()

    await custody.submitAndWait(
      { ...PAYMENT_TX, DestinationTag: 4242 },
      makeContext(custody, {
        partyRefs: ENDPOINT_REFS,
        ledger: landedAs({ Destination: TAKER, DestinationTag: 4242 }),
      }),
    )

    expect(postedOperation(http)).toMatchObject({
      type: 'Payment',
      destination: { type: 'Endpoint', endpointId: 'endpoint-1' },
      destinationTag: 4242,
    })
  })

  it('refuses a reference bound to another address than the transaction names', async () => {
    const { custody, http } = await makeCustody()
    const before = http.requests.length

    await expect(
      custody.submitAndWait(
        PAYMENT_TX,
        makeContext(custody, {
          partyRefs: {
            Destination: {
              ref: { endpointId: 'endpoint-1' },
              address: PRIMARY_ADDRESS,
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(IntentValidationError)
    // Nothing was proposed.
    expect(
      http.requests
        .slice(before)
        .some((request) => request.url.endsWith('/v1/intents')),
    ).toBe(false)
  })

  it('reports a referenced payment that landed on another address', async () => {
    // Custody resolves the endpoint itself: it may have changed since the
    // write resolved it.
    const { custody } = await makeCustody()

    await expect(
      custody.submitAndWait(
        PAYMENT_TX,
        makeContext(custody, {
          partyRefs: ENDPOINT_REFS,
          ledger: landedAs({ Destination: PRIMARY_ADDRESS }),
        }),
      ),
    ).rejects.toThrow(PartyMismatchError)
  })

  it('reports a referenced payment that landed with another destination tag', async () => {
    const { custody } = await makeCustody()

    await expect(
      custody.submitAndWait(
        { ...PAYMENT_TX, DestinationTag: 4242 },
        makeContext(custody, {
          partyRefs: ENDPOINT_REFS,
          ledger: landedAs({ Destination: TAKER }),
        }),
      ),
    ).rejects.toThrow(/DestinationTag is unset, not 4242/u)
  })

  it('does not check the landed transaction of a write that used no reference', async () => {
    const { custody } = await makeCustody()

    await expect(
      custody.submitAndWait(
        PAYMENT_TX,
        makeContext(custody, {
          ledger: landedAs({ Destination: PRIMARY_ADDRESS }),
        }),
      ),
    ).resolves.toMatchObject({ source: 'custody' })
  })

  it('sends the plain address when there is no reference', async () => {
    const { custody, http } = await makeCustody()

    await custody.submitAndWait(PAYMENT_TX, makeContext(custody))

    expect(postedOperation(http)).toMatchObject({
      destination: { type: 'Address', address: TAKER },
    })
  })

  it('resolves an endpoint id to its address and destination tag', async () => {
    const { custody, http } = await makeCustody({
      endpoint: () =>
        ok({
          data: {
            id: 'endpoint-1',
            address: TAKER,
            ledgerId: 'xrpl-1',
            parameters: { type: 'XRPL', destinationTag: 4242 },
          },
        }),
    })
    const { account } = makeContext(custody)

    await expect(
      custody.resolveParty(
        { endpointId: 'endpoint-1' },
        { ...account, ledgerId: 'xrpl-1' },
      ),
    ).resolves.toStrictEqual({ address: TAKER, destinationTag: 4242 })
    expect(
      http.requests.some((request) =>
        request.url.endsWith(`/v1/domains/${DOMAIN_ID}/endpoints/endpoint-1`),
      ),
    ).toBe(true)
  })

  it('resolves an account id to that account’s address on the same ledger', async () => {
    const { custody } = await makeCustody()
    const { account } = makeContext(custody)

    await expect(
      custody.resolveParty(
        { accountId: ACCOUNT_ID },
        { ...account, ledgerId: 'xrpl-1' },
      ),
    ).resolves.toStrictEqual({ address: PRIMARY_ADDRESS })
  })

  it('reports an endpoint the domain does not have', async () => {
    const { custody } = await makeCustody()
    const { account } = makeContext(custody)

    await expect(
      custody.resolveParty({ endpointId: 'missing' }, account),
    ).rejects.toBeInstanceOf(IntentValidationError)
  })

  it('reports an id Custody does not accept as one', async () => {
    // Custody answers an alias, or anything else that is not a UUID, with 400.
    const { custody } = await makeCustody({ endpoint: () => status(400, {}) })
    const { account } = makeContext(custody)

    await expect(
      custody.resolveParty({ endpointId: 'treasury-alias' }, account),
    ).rejects.toThrow(/does not accept endpoint treasury-alias as an id/u)
  })
})

describe('RippleCustody.releaseQuarantinedTransfers', () => {
  it.each([
    ['an account id', { accountId: ACCOUNT_ID }],
    ['an address', { account: PRIMARY_ADDRESS }],
  ])(
    'rejects an empty transfer id list for %s without calling Custody',
    async (_name, account) => {
      // Custody accepts a release of nothing as a valid intent, so the SDK has
      // to be the one to refuse it — before the address lookup, too.
      const { custody, http } = await makeCustody()
      const before = http.requests.length

      await expect(
        custody.releaseQuarantinedTransfers({ ...account, transferIds: [] }),
      ).rejects.toThrow(IntentValidationError)

      expect(http.requests).toHaveLength(before)
    },
  )
})

describe('RippleCustody.submitAsync', () => {
  it('posts a native intent and returns a handle without blocking on the outcome', async () => {
    const { custody, http } = await makeCustody({
      // Still pending: a blocking submit would hang, but submitAsync returns now.
      intentGet: () => ok(intentBody('intent-1', 'Open')),
    })

    const handle = await custody.submitAsync(PAYMENT_TX, makeContext(custody))

    expect(handle.kind).toBe('ripple-custody')
    expect(handle.id).toBeTruthy()
    expect(handle.custodian).toBe(custody)
    expect(
      http.requests.some(
        (request) =>
          request.method === 'POST' && request.url.endsWith('/v1/intents'),
      ),
    ).toBe(true)
  })

  it('handle.poll() reports the current (non-terminal) intent status without throwing', async () => {
    const { custody } = await makeCustody({
      intentGet: () => ok(intentBody('intent-1', 'Open')),
    })

    const handle = await custody.submitAsync(PAYMENT_TX, makeContext(custody))
    const snapshot = await handle.poll()

    expect(snapshot.source).toBe('custody')
    const entity = snapshot.response as { state: { status: string } }
    expect(entity.state.status).toBe('Open')
  })

  it('handle.wait() resolves once the intent reaches Executed', async () => {
    const { custody } = await makeCustody()

    const handle = await custody.submitAsync(PAYMENT_TX, makeContext(custody))
    const result = await handle.wait()

    expect(result.source).toBe('custody')
    expect(result.intentId).toBe(handle.id)
  })

  it('absorbs a 409 on the intent POST and returns a handle over the existing intent', async () => {
    const { custody } = await makeCustody({
      intentCreate: () => status(409, { message: 'intent already exists' }),
      intentGet: () => ok(intentBody('intent-1', 'Open')),
    })

    const handle = await custody.submitAsync(PAYMENT_TX, makeContext(custody))

    expect(handle.kind).toBe('ripple-custody')
    expect(handle.id).toBeTruthy()
  })

  it('throws for the raw-signing path (async not supported there)', async () => {
    const { custody } = await makeCustody({}, { allowRawSigning: true })

    await expect(
      custody.submitAsync(OFFER_CANCEL_TX, makeContext(custody)),
    ).rejects.toThrow(SimpleXRPLError)
  })
})

describe('RippleCustody version checks', () => {
  const VENDORED_VERSION: unknown =
    JSON.parse(VENDORED_SPEC).info['x-app-version']

  /**
   * Whether any recorded request hit a URL containing `fragment`.
   *
   * @param http - The fake transport.
   * @param fragment - The URL fragment to look for.
   * @returns `true` if a request matched.
   */
  const requested = (http: FakeHttpPort, fragment: string): boolean =>
    http.requests.some((request) => request.url.includes(fragment))

  let warn: jest.SpyInstance
  beforeEach(() => {
    warn = jest.spyOn(process, 'emitWarning').mockReturnValue(undefined)
  })
  afterEach(() => {
    warn.mockRestore()
  })

  it('detects the version from the instance OpenAPI document, without credentials', async () => {
    const { custody, http } = await makeCustody()

    expect(custody.backendVersion).toBe(VENDORED_VERSION)
    const specRequest = http.requests.find((request) =>
      request.url.includes('/api/OpenAPI'),
    )
    expect(specRequest?.url).toBe(
      'https://custody.example.com/api/OpenAPI?scope=&layout=',
    )
    expect(specRequest?.headers.Authorization).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('uses a pinned version without fetching the document', async () => {
    const { custody, http } = await makeCustody({}, { apiVersion: '1.35' })

    expect(custody.backendVersion).toBe('1.35')
    expect(requested(http, '/api/OpenAPI')).toBe(false)
  })

  it('rejects an unknown pinned version', async () => {
    await expect(
      makeCustody({}, { apiVersion: '9.99' as CustodyApiVersion }),
    ).rejects.toThrow(/Unknown Ripple Custody apiVersion '9\.99'/u)
  })

  it('blocks a native write the version has no operation for, before posting an intent', async () => {
    // Custody 1.23–1.31 modelled XRPL orders as plain payments, with no
    // native operations at all.
    const { custody, http } = await makeCustody({}, { apiVersion: '1.31' })

    const submission = custody.submitAndWait(PAYMENT_TX, makeContext(custody))

    await expect(submission).rejects.toBeInstanceOf(UnsupportedInVersionError)
    await expect(submission).rejects.toMatchObject({
      kind: 'xrplOperation',
      capability: 'Payment',
      sdkMethod: 'submitting Payment',
      appVersion: '1.31',
      source: 'pinned',
    })
    expect(
      http.requests.some(
        (request) =>
          request.method === 'POST' && request.url.endsWith('/v1/intents'),
      ),
    ).toBe(false)
  })

  it('blocks api.call for an endpoint the version does not serve', async () => {
    // GET /v1/health arrived in 1.36.
    const { custody, http } = await makeCustody({}, { apiVersion: '1.35' })

    await expect(
      custody.api.call('HealthController_liveness'),
    ).rejects.toMatchObject({
      kind: 'endpoint',
      capability: 'GET /v1/health',
      sdkMethod: "api.call('HealthController_liveness')",
    })
    expect(requested(http, '/v1/health')).toBe(false)
  })

  it('blocks api.propose of a transaction order whose XRPL operation the version lacks', async () => {
    const { custody } = await makeCustody({}, { apiVersion: '1.31' })
    const payload = {
      type: 'v0_CreateTransactionOrder',
      id: '00000000-0000-7000-8000-000000000000',
      accountId: ACCOUNT_ID,
      parameters: {
        type: 'XRPL',
        operation: { type: 'TrustSet' },
      },
      customProperties: {},
    } as unknown as CustodyProposePayload

    await expect(custody.api.propose(payload)).rejects.toMatchObject({
      kind: 'xrplOperation',
      capability: 'TrustSet',
      sdkMethod: 'api.propose',
    })
  })

  it('lets calls through, warning once, when the document cannot be fetched', async () => {
    const { custody } = await makeCustody({ openApi: () => status(404) })

    expect(custody.backendVersion).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('HTTP 404'),
      expect.objectContaining({
        code: 'SIMPLEXRPL_CUSTODY_VERSION_UNDETECTED',
      }),
    )
    await expect(
      custody.submitAndWait(PAYMENT_TX, makeContext(custody)),
    ).resolves.toMatchObject({ source: 'custody' })
  })

  it('blocks a devbox-only endpoint on an official instance, naming the devbox build', async () => {
    const { custody, http } = await makeCustody()

    await expect(
      custody.api.call('initiateParametersCompute', {
        path: { domainId: DOMAIN_ID, accountId: ACCOUNT_ID },
        body: {} as never,
      }),
    ).rejects.toMatchObject({
      kind: 'endpoint',
      availability: 'pre-release Custody builds',
    })
    expect(requested(http, '/parameters-compute')).toBe(false)
  })

  it('skips detection silently when autoDetectVersion is false', async () => {
    const { custody, http } = await makeCustody(
      {},
      { autoDetectVersion: false },
    )

    expect(custody.backendVersion).toBeUndefined()
    expect(requested(http, '/api/OpenAPI')).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('RippleCustody with an HSM/KMS signer', () => {
  const canonicalize = canonicalizeImport as unknown as (
    value: unknown,
  ) => string
  const HSM_KEY = generateTestKey('secp256r1')
  const HSM_PUBLIC = createPublicKey(HSM_KEY)

  /**
   * A secp256r1 port that signs digests like an HSM, recording the contexts it
   * was asked to sign for.
   *
   * @returns The port and its recorded contexts.
   */
  function hsmPort(): {
    port: CustodySignerPort
    contexts: CustodySignContext[]
  } {
    const contexts: CustodySignContext[] = []
    const { d: scalar } = createPrivateKey(HSM_KEY).export({ format: 'jwk' })
    const port: CustodySignerPort = {
      algorithm: 'secp256r1',
      publicKey: async () =>
        HSM_PUBLIC.export({ type: 'spki', format: 'pem' }).toString(),
      async sign(digest, context) {
        contexts.push(context)
        return p256
          .sign(digest, Buffer.from(scalar ?? '', 'base64url'))
          .toDERRawBytes()
      },
    }
    return { port, contexts }
  }

  const createWith = async (
    auth: Parameters<typeof RippleCustody.create>[0]['auth'],
  ): Promise<{ custody: RippleCustody; http: FakeHttpPort }> => {
    const http = buildHttp()
    const custody = await RippleCustody.create({
      gatewayUrl: 'https://custody.example.com',
      auth,
      domainId: DOMAIN_ID,
      primary: PRIMARY_ADDRESS,
      http,
    })
    return { custody, http }
  }

  it('logs in with the signer’s public key and a challenge signature it made', async () => {
    const { port, contexts } = hsmPort()

    const { http } = await createWith({
      signer: port,
      tokenUrl: 'https://auth.example.com/token',
    })

    const login = http.requests.find((request) =>
      request.url.includes('auth.example.com'),
    )
    const form = new URLSearchParams(login?.body ?? '')
    expect(form.get('public_key')).toBe(
      HSM_PUBLIC.export({ type: 'spki', format: 'der' }).toString('base64'),
    )
    expect(
      verify(
        'sha256',
        Buffer.from(form.get('challenge') ?? ''),
        HSM_PUBLIC,
        Buffer.from(form.get('signature') ?? '', 'base64'),
      ),
    ).toBe(true)
    expect(contexts).toEqual(['auth-challenge'])
  })

  it('signs the intents it proposes through the signer', async () => {
    const { port, contexts } = hsmPort()
    const { custody, http } = await createWith({
      signer: port,
      tokenUrl: 'https://auth.example.com/token',
    })

    await custody.submitAndWait(PAYMENT_TX, makeContext(custody))

    const posted = http.requests.find(
      (request) =>
        request.method === 'POST' && request.url.endsWith('/v1/intents'),
    )
    const body = JSON.parse(posted?.body ?? '{}') as {
      request: unknown
      signature: string
    }
    expect(
      verify(
        'sha256',
        Buffer.from(canonicalize(body.request)),
        HSM_PUBLIC,
        Buffer.from(body.signature, 'base64'),
      ),
    ).toBe(true)
    expect(contexts).toEqual(['auth-challenge', 'intent'])
  })

  it('refuses a signing key and a signer together', async () => {
    const { port } = hsmPort()

    await expect(
      createWith({
        signingKey: SIGNING_KEY,
        signer: port,
        tokenUrl: 'https://auth.example.com/token',
      } as unknown as Parameters<typeof RippleCustody.create>[0]['auth']),
    ).rejects.toThrow(
      'RippleCustody auth takes either signingKey or signer, not both',
    )
  })
})

describe('RippleCustody debug logging', () => {
  it('logs every request with its credentials masked', async () => {
    const entries: Array<{
      message: string
      fields?: Record<string, unknown>
    }> = []
    const jwt = makeJwt({ exp: 9_999_999_999 })

    await RippleCustody.create({
      gatewayUrl: 'https://custody.example.com',
      auth: {
        signingKey: SIGNING_KEY,
        tokenUrl: 'https://auth.example.com/token',
      },
      domainId: DOMAIN_ID,
      primary: PRIMARY_ADDRESS,
      http: buildHttp(),
      debug: {
        debug(message, fields): void {
          entries.push({ message, fields })
        },
      },
    })

    const messages = entries.map((entry) => entry.message)
    // The token exchange, version detection, and API calls alike.
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^Ripple Custody POST https:\/\/auth\.example\.com\/token → 200 \(\d+ ms\)$/u,
        ),
        expect.stringMatching(
          /^Ripple Custody GET \S+\/api\/OpenAPI\S* → 200/u,
        ),
        expect.stringMatching(
          /^Ripple Custody GET https:\/\/custody\.example\.com\/v1\/me → 200/u,
        ),
      ]),
    )
    const me = entries.find((entry) => entry.message.includes('/v1/me'))
    expect(me?.fields?.requestHeaders).toMatchObject({
      Authorization: 'Bearer [REDACTED]',
    })
    expect(JSON.stringify(entries)).not.toContain(jwt)
  })
})

describe('RippleCustody requestTimeoutMs', () => {
  it('bounds the auth and API requests, leaving detection its own budget', async () => {
    const http = buildHttp()

    await RippleCustody.create({
      gatewayUrl: 'https://custody.example.com',
      auth: {
        signingKey: SIGNING_KEY,
        tokenUrl: 'https://auth.example.com/token',
      },
      domainId: DOMAIN_ID,
      primary: PRIMARY_ADDRESS,
      requestTimeoutMs: 5000,
      http,
    })

    const timeoutFor = (fragment: string): number | undefined =>
      http.requests.find((request) => request.url.includes(fragment))?.timeoutMs
    expect(timeoutFor('auth.example.com')).toBe(5000)
    expect(timeoutFor('/v1/me')).toBe(5000)
    // Version detection keeps its own, shorter budget.
    expect(timeoutFor('/api/OpenAPI')).toBe(15_000)
  })
})

describe('RippleCustody without a domainId', () => {
  /**
   * Create a RippleCustody with no domainId, over the default routes plus a
   * `GET /v1/addresses` answer.
   *
   * @param addresses - The address references `/v1/addresses` lists.
   * @param me - The `/v1/me` body.
   * @returns The custodian.
   */
  async function createWithout(
    addresses: Array<Record<string, unknown>>,
    me: unknown = meBody(DOMAIN_ID, AUTHOR_USER_ID),
  ): Promise<RippleCustody> {
    const base = buildHttp({ me: (): HttpResponse => ok(me) })
    return RippleCustody.create({
      gatewayUrl: 'https://custody.example.com',
      auth: {
        signingKey: SIGNING_KEY,
        tokenUrl: 'https://auth.example.com/token',
      },
      primary: PRIMARY_ADDRESS,
      autoDetectVersion: false,
      http: {
        async send(request: HttpRequest): Promise<HttpResponse> {
          if (request.url.includes('/v1/addresses?')) {
            return ok({ items: addresses, count: addresses.length })
          }
          return base.send(request)
        },
      },
    })
  }

  /**
   * An account address reference for the primary.
   *
   * @param domainId - The domain holding it.
   * @param ledgerId - The ledger it is on.
   * @returns The reference.
   */
  function primaryIn(
    domainId: string,
    ledgerId = 'xrpl-1',
  ): Record<string, unknown> {
    return {
      id: `${domainId}-${ledgerId}`,
      type: 'AccountAddressReference',
      address: PRIMARY_ADDRESS,
      ledgerId,
      domainId,
      accountId: ACCOUNT_ID,
      createdAt: '2026-01-01T00:00:00Z',
      custodyType: 'SubCustody',
    }
  }

  it('finds the domain from the primary address', async () => {
    // On two ledgers in the user's domain, and in a domain the user can't use.
    const custody = await createWithout([
      primaryIn(DOMAIN_ID),
      primaryIn(DOMAIN_ID, 'xrpl-0'),
      primaryIn('not-my-domain'),
    ])

    expect(custody.domainId).toBe(DOMAIN_ID)
    expect(custody.primary.address).toBe(PRIMARY_ADDRESS)
  })

  it('throws when none of the user’s domains holds the primary', async () => {
    await expect(createWithout([primaryIn('not-my-domain')])).rejects.toThrow(
      `No Custody account in the API user's domains holds the primary address ${PRIMARY_ADDRESS}; check the address, or set domainId`,
    )
  })

  it('throws when several of the user’s domains hold the primary', async () => {
    const me = {
      publicKey: '',
      domains: ['domain-a', 'domain-b'].map((id) => ({
        id,
        alias: id,
        userReference: { id: AUTHOR_USER_ID, alias: 'author', roles: [] },
      })),
    }

    await expect(
      createWithout([primaryIn('domain-a'), primaryIn('domain-b')], me),
    ).rejects.toThrow(
      `The primary address ${PRIMARY_ADDRESS} is held in 2 Custody domains (domain-a, domain-b); set domainId to pick one`,
    )
  })
})

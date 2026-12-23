import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Wallet } from 'xrpl'

import { RippleCustody } from '../../../src/custodians/ripple/ripple-custody.js'
import type {
  HttpRequest,
  HttpResponse,
} from '../../../src/custodians/ripple/transport/http-port.js'
import type { Account } from '../../../src/domain/index.js'
import { CustodyApiError, SimpleXRPLError } from '../../../src/errors.js'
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
  meBody,
  ok,
  status,
} from './test-utils.js'

const HOLDER = Wallet.generate().classicAddress
const HOLDER_ID = 'acc-1'
const LEDGER_ID = 'xrpl-1'
const ISSUANCE = '00000001ABCDEF0123456789ABCDEF0123456789ABCDEF01'
const OTHER_ISSUANCE = '00000002ABCDEF0123456789ABCDEF0123456789ABCDEF01'
const TICKER_ID = 'ticker-confidential'
const DECRYPTION_ID = 'decryption-1'

const SPEC = JSON.parse(
  readFileSync(
    join(process.cwd(), 'openapi', 'custody', 'devbox', 'cmpt', 'public.json'),
    'utf8',
  ),
) as Record<string, unknown>

/**
 * A ticker as Custody lists it.
 *
 * @param id - The ticker's id.
 * @param type - Which kind of XRPL ticker it is.
 * @param issuanceId - The token it is for.
 * @returns The ticker.
 */
function ticker(
  id: string,
  type: string,
  issuanceId: string,
): Record<string, unknown> {
  return {
    data: {
      id,
      ledgerId: LEDGER_ID,
      ledgerDetails: { type: 'XRPL', properties: { type, issuanceId } },
    },
  }
}

// Custody may write the issuance id in either case.
const CONFIDENTIAL_TICKER = ticker(
  TICKER_ID,
  'ConfidentialMultiPurposeToken',
  ISSUANCE.toLowerCase(),
)

/**
 * What a test can change about the fake Custody instance, starting with the
 * pages of tickers it serves, in order.
 */
interface Routes {
  tickerPages?: Array<Array<Record<string, unknown>>>

  /** The account's balances under the confidential ticker. */
  balances?: Array<Record<string, unknown>>

  /** Custody's answer to the decryption request. */
  startDecryption?: HttpResponse

  /**
   * Custody's answers to each read of the decryption, in order; the last one
   * repeats.
   */
  decryption?: HttpResponse[]
}

/**
 * Build the fake Custody transport.
 *
 * @param routes - Per-test overrides.
 * @param requests - Receives every request Custody is sent.
 * @returns The transport.
 */
function buildHttp(routes: Routes, requests: HttpRequest[]): FakeHttpPort {
  const pages = routes.tickerPages ?? [[CONFIDENTIAL_TICKER]]
  const decryption = Array.from(
    routes.decryption ?? [
      ok({ id: DECRYPTION_ID, status: 'Completed', decryptedAmount: '30' }),
    ],
  )
  // eslint-disable-next-line complexity -- a flat routing table
  return new FakeHttpPort((request: HttpRequest): HttpResponse => {
    const { url, method } = request
    if (url.includes('auth.example.com')) {
      return ok({ access_token: makeJwt({ exp: 9_999_999_999 }) })
    }
    if (url.includes('/api/OpenAPI')) {
      return ok(SPEC)
    }
    if (url.endsWith('/v1/me')) {
      return ok(meBody(DOMAIN_ID, AUTHOR_USER_ID))
    }
    if (url.includes('/v1/ledgers')) {
      return ok(ledgersBody([{ id: LEDGER_ID, type: 'XRPL' }]))
    }
    requests.push(request)
    if (url.includes('/v1/tickers')) {
      const cursor = new URL(url).searchParams.get('startingAfter')
      const index = cursor === null ? 0 : Number(cursor)
      const next = index + 1 < pages.length ? `${index + 1}` : undefined
      return ok({
        items: pages[index],
        count: pages[index].length,
        nextStartingAfter: next,
      })
    }
    if (url.includes('/balances')) {
      return ok({
        items: routes.balances ?? [{ tickerId: TICKER_ID, totalAmount: '249' }],
        count: 1,
      })
    }
    if (method === 'POST' && url.endsWith('/internal/v1/cmpt-cb-in')) {
      return (
        routes.startDecryption ?? ok({ id: DECRYPTION_ID, status: 'Pending' })
      )
    }
    if (url.endsWith(`/internal/v1/cmpt-cb-in/${DECRYPTION_ID}`)) {
      const [next] = decryption
      if (decryption.length > 1) {
        decryption.shift()
      }
      return next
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
    if (url.includes('/accounts')) {
      return ok(accountsBody([{ id: HOLDER_ID, ledgerId: LEDGER_ID }]))
    }
    throw new Error(`unexpected request: ${method} ${url}`)
  })
}

/** A custodian over the fake instance, and the requests it made. */
interface Harness {
  readonly custody: RippleCustody
  readonly account: Account

  /** Every request sent after the custodian was constructed. */
  readonly requests: HttpRequest[]

  /** Read the holder's confidential balance of the token. */
  readonly read: () => ReturnType<RippleCustody['readConfidentialBalance']>
}

/**
 * Construct a RippleCustody over the fake instance.
 *
 * @param routes - Per-test overrides.
 * @param options - Construction overrides.
 * @param options.ledgerId - The ledger the account is known to be on;
 *   `null` for none.
 * @param options.defaultTimeoutMs - How long the custodian waits by default.
 * @returns The harness.
 */
async function makeHarness(
  routes: Routes = {},
  options: { ledgerId?: string | null; defaultTimeoutMs?: number } = {},
): Promise<Harness> {
  const ledgerId =
    options.ledgerId === null ? undefined : (options.ledgerId ?? LEDGER_ID)
  const requests: HttpRequest[] = []
  const custody = await RippleCustody.create({
    gatewayUrl: 'https://custody.example.com',
    auth: {
      signingKey: SIGNING_KEY,
      tokenUrl: 'https://auth.example.com/token',
    },
    domainId: DOMAIN_ID,
    primary: HOLDER,
    defaultTimeoutMs: options.defaultTimeoutMs ?? 50,
    http: buildHttp(routes, requests),
  })
  const account: Account = {
    address: HOLDER,
    custodianRef: HOLDER_ID,
    ledgerId,
    signer: custody,
  }
  requests.length = 0
  return {
    custody,
    account,
    requests,
    read: async () =>
      custody.readConfidentialBalance({ account, mptIssuanceID: ISSUANCE }),
  }
}

/**
 * The requests made to one part of Custody's API.
 *
 * @param requests - Every request.
 * @param fragment - What the request's path contains.
 * @returns The matching requests.
 */
function requestsTo(requests: HttpRequest[], fragment: string): HttpRequest[] {
  return requests.filter((request) => request.url.includes(fragment))
}

describe('RippleCustody.readConfidentialBalance', () => {
  it('reads the spendable balance from the confidential ticker and has the inbox decrypted', async () => {
    const harness = await makeHarness()

    await expect(harness.read()).resolves.toEqual({
      spending: BigInt(249),
      inbox: BigInt(30),
    })

    const [tickers] = requestsTo(harness.requests, '/v1/tickers')
    expect(new URL(tickers.url).searchParams.getAll('ledgerId')).toEqual([
      LEDGER_ID,
    ])
    const [balances] = requestsTo(harness.requests, '/balances')
    expect(balances.url).toContain(
      `/v1/domains/${DOMAIN_ID}/accounts/${HOLDER_ID}/balances`,
    )
    expect(new URL(balances.url).searchParams.getAll('ticker.id')).toEqual([
      TICKER_ID,
    ])
    const [started] = requestsTo(harness.requests, '/internal/v1/cmpt-cb-in')
    expect(started.method).toBe('POST')
    expect(JSON.parse(started.body ?? '{}')).toEqual({
      accountId: HOLDER_ID,
      domainId: DOMAIN_ID,
      ledgerId: LEDGER_ID,
      issuanceId: ISSUANCE,
    })
  })

  it('finds the confidential ticker among every page, past the token’s public one', async () => {
    const harness = await makeHarness({
      tickerPages: [
        [
          ticker('ticker-public', 'MultiPurposeToken', ISSUANCE),
          ticker(
            'ticker-other',
            'ConfidentialMultiPurposeToken',
            OTHER_ISSUANCE,
          ),
        ],
        [],
        [CONFIDENTIAL_TICKER],
      ],
    })

    await expect(harness.read()).resolves.toMatchObject({
      spending: BigInt(249),
    })
    expect(requestsTo(harness.requests, '/v1/tickers')).toHaveLength(3)
  })

  it('looks the ticker up once, then remembers it', async () => {
    const harness = await makeHarness()

    await harness.read()
    await harness.read()

    expect(requestsTo(harness.requests, '/v1/tickers')).toHaveLength(1)
    expect(requestsTo(harness.requests, '/balances')).toHaveLength(2)
  })

  it('reports no spendable balance when Custody keeps no confidential ticker for the token', async () => {
    const harness = await makeHarness({
      tickerPages: [[ticker('ticker-public', 'MultiPurposeToken', ISSUANCE)]],
    })

    await expect(harness.read()).resolves.toEqual({
      spending: undefined,
      inbox: BigInt(30),
    })
    expect(requestsTo(harness.requests, '/balances')).toHaveLength(0)
  })

  it('reads an account without a balance under the ticker as holding nothing', async () => {
    const harness = await makeHarness({ balances: [] })

    await expect(harness.read()).resolves.toMatchObject({
      spending: BigInt(0),
    })
  })

  it.each([
    ['is not served', 404],
    ['is not permitted', 403],
  ])(
    'leaves the inbox out when its decryption %s, and still reads the rest',
    async (_case, code) => {
      const harness = await makeHarness({
        startDecryption: status(code, { reason: 'NotAvailable' }),
      })

      await expect(harness.read()).resolves.toEqual({
        spending: BigInt(249),
        inbox: undefined,
      })
    },
  )

  it('leaves the inbox out for an account with no known ledger, asking nothing', async () => {
    const harness = await makeHarness({}, { ledgerId: null })

    await expect(harness.read()).resolves.toEqual({
      spending: BigInt(249),
      inbox: undefined,
    })
    expect(requestsTo(harness.requests, '/internal/')).toHaveLength(0)
    const [tickers] = requestsTo(harness.requests, '/v1/tickers')
    expect(new URL(tickers.url).searchParams.has('ledgerId')).toBe(false)
  })

  it('waits for the decryption, through answers that are not ready yet', async () => {
    const harness = await makeHarness(
      {
        decryption: [
          status(404, { reason: 'EntityNotFoundError' }),
          ok({ id: DECRYPTION_ID, status: 'Preparing' }),
          ok({
            id: DECRYPTION_ID,
            status: 'Completed',
            decryptedAmount: '7',
          }),
        ],
      },
      { defaultTimeoutMs: 60_000 },
    )
    jest.useFakeTimers()
    try {
      const reading = harness.read()
      await jest.advanceTimersByTimeAsync(10_000)

      await expect(reading).resolves.toMatchObject({ inbox: BigInt(7) })
    } finally {
      jest.useRealTimers()
    }
    expect(
      requestsTo(harness.requests, `/cmpt-cb-in/${DECRYPTION_ID}`),
    ).toHaveLength(3)
  })

  it('leaves the inbox out when the decryption finishes without an amount', async () => {
    const harness = await makeHarness({
      decryption: [ok({ id: DECRYPTION_ID, status: 'Completed' })],
    })

    await expect(harness.read()).resolves.toMatchObject({ inbox: undefined })
  })

  it('reports a decryption Custody could not carry out, with its reason', async () => {
    const harness = await makeHarness({
      decryption: [
        ok({ id: DECRYPTION_ID, status: 'Failed', error: 'no key for it' }),
      ],
    })

    await expect(harness.read()).rejects.toThrow(
      /could not decrypt the confidential inbox of .*: no key for it/u,
    )
  })

  it('gives up on a decryption that does not finish in time', async () => {
    const harness = await makeHarness({
      decryption: [ok({ id: DECRYPTION_ID, status: 'Pending' })],
    })

    const reading = harness.read()

    await expect(reading).rejects.toThrow(SimpleXRPLError)
    await expect(reading).rejects.toThrow(/did not finish decrypting/u)
  })

  it('passes on a failure that is not the decryption being unavailable', async () => {
    const harness = await makeHarness({
      startDecryption: status(500, { reason: 'InternalError' }),
    })

    await expect(harness.read()).rejects.toThrow(CustodyApiError)
  })

  it('refuses an amount that is not a whole number', async () => {
    const harness = await makeHarness({
      balances: [{ tickerId: TICKER_ID, totalAmount: '2.5' }],
    })

    await expect(harness.read()).rejects.toThrow(
      /'2\.5' as a confidential balance/u,
    )
  })
})

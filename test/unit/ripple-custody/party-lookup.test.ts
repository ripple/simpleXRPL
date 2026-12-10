import { Wallet } from 'xrpl'

import type { CustodyApi } from '../../../src/custodians/ripple/api.js'
import { resolveCustodyParty } from '../../../src/custodians/ripple/discovery/party-lookup.js'
import { CustodyApiError, IntentValidationError } from '../../../src/index.js'
import type { Account } from '../../../src/index.js'

const DOMAIN = 'domain-1'
const LEDGER = 'xrpl-testnet'
const ADDRESS = Wallet.generate().classicAddress
const OTHER_ADDRESS = Wallet.generate().classicAddress

/** One row of `GET .../accounts/{accountId}/addresses`. */
interface AddressRow {
  readonly address: string
  readonly ledgerId: string
  readonly scope: string
}

/**
 * What the stubbed API serves: each Custody account's addresses by account
 * id, each endpoint's data by endpoint id, or an error every call throws.
 */
interface Served {
  readonly addresses?: Record<string, readonly AddressRow[]>
  readonly endpoints?: Record<string, Record<string, unknown>>
  readonly failure?: Error
}

/**
 * A stand-in for the Custody API that serves account addresses and endpoints
 * from fixed tables, and answers 404 for anything else.
 *
 * @param served - The tables.
 * @returns The API and the calls it received.
 */
function stubApi(served: Served): { api: CustodyApi; calls: unknown[] } {
  const calls: unknown[] = []
  const notFound = (): CustodyApiError => new CustodyApiError(404, {})
  const api = {
    async *paginate(
      operationId: string,
      args: { path: { accountId: string } },
    ): AsyncGenerator<{ data: AddressRow }> {
      calls.push([operationId, args])
      if (served.failure !== undefined) {
        throw served.failure
      }
      const rows = served.addresses?.[args.path.accountId]
      if (rows === undefined) {
        throw notFound()
      }
      for (const data of rows) {
        yield { data }
      }
    },
    async call(
      operationId: string,
      args: { path: { endpointId: string } },
    ): Promise<{ data: Record<string, unknown> }> {
      calls.push([operationId, args])
      if (served.failure !== undefined) {
        throw served.failure
      }
      const data = served.endpoints?.[args.path.endpointId]
      if (data === undefined) {
        throw notFound()
      }
      return { data }
    },
  }
  return { api: api as unknown as CustodyApi, calls }
}

/**
 * The account making the write.
 *
 * @param ledgerId - The ledger its record is on, if it names one.
 * @returns The account.
 */
function writer(ledgerId?: string): Account {
  return { address: 'rWriter', ledgerId } as unknown as Account
}

describe('resolveCustodyParty for an account id', () => {
  it('returns the account’s external address on the writer’s ledger', async () => {
    const { api, calls } = stubApi({
      addresses: {
        'account-1': [
          { address: 'rInternal', ledgerId: LEDGER, scope: 'Internal' },
          { address: OTHER_ADDRESS, ledgerId: 'xrpl', scope: 'External' },
          { address: ADDRESS, ledgerId: LEDGER, scope: 'External' },
        ],
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { accountId: 'account-1' },
      ),
    ).resolves.toStrictEqual({ address: ADDRESS })
    expect(calls).toStrictEqual([
      ['getAddresses', { path: { domainId: DOMAIN, accountId: 'account-1' } }],
    ])
  })

  it('accepts the same address listed on the ledger more than once', async () => {
    const { api } = stubApi({
      addresses: {
        'account-1': [
          { address: ADDRESS, ledgerId: LEDGER, scope: 'External' },
          { address: ADDRESS, ledgerId: LEDGER, scope: 'External' },
        ],
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { accountId: 'account-1' },
      ),
    ).resolves.toStrictEqual({ address: ADDRESS })
  })

  it('refuses an account with no address on the writer’s ledger', async () => {
    const { api } = stubApi({
      addresses: {
        'account-1': [
          { address: ADDRESS, ledgerId: 'xrpl', scope: 'External' },
        ],
      },
    })

    const attempt = resolveCustodyParty(
      { api, domainId: DOMAIN, account: writer(LEDGER) },
      { accountId: 'account-1' },
    )

    await expect(attempt).rejects.toBeInstanceOf(IntentValidationError)
    await expect(attempt).rejects.toThrow(
      /account-1 has no address on xrpl-testnet/u,
    )
  })

  it('goes by XRPL addresses when the writer names no ledger', async () => {
    const { api } = stubApi({
      addresses: {
        'account-1': [
          { address: '0xabc', ledgerId: 'ethereum', scope: 'External' },
          { address: ADDRESS, ledgerId: LEDGER, scope: 'External' },
        ],
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer() },
        { accountId: 'account-1' },
      ),
    ).resolves.toStrictEqual({ address: ADDRESS })
  })

  it('refuses to choose between several addresses with no ledger to go by', async () => {
    const { api } = stubApi({
      addresses: {
        'account-1': [
          { address: ADDRESS, ledgerId: LEDGER, scope: 'External' },
          { address: OTHER_ADDRESS, ledgerId: 'xrpl', scope: 'External' },
        ],
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer() },
        { accountId: 'account-1' },
      ),
    ).rejects.toThrow(/several addresses on XRPL ledgers/u)
  })

  it('refuses to choose between several addresses on the writer’s ledger', async () => {
    const { api } = stubApi({
      addresses: {
        'account-1': [
          { address: ADDRESS, ledgerId: LEDGER, scope: 'External' },
          { address: OTHER_ADDRESS, ledgerId: LEDGER, scope: 'External' },
        ],
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { accountId: 'account-1' },
      ),
    ).rejects.toThrow(/several addresses on xrpl-testnet\./u)
  })

  it('reports an id Custody does not accept as one', async () => {
    // Custody answers an alias (anything that is not a UUID) with 400.
    const { api } = stubApi({ failure: new CustodyApiError(400, {}) })

    const attempt = resolveCustodyParty(
      { api, domainId: DOMAIN, account: writer(LEDGER) },
      { accountId: 'treasury' },
    )

    await expect(attempt).rejects.toBeInstanceOf(IntentValidationError)
    await expect(attempt).rejects.toThrow(
      /does not accept account treasury as an id/u,
    )
  })

  it('reports an account Custody does not have', async () => {
    const { api } = stubApi({ addresses: {} })

    const attempt = resolveCustodyParty(
      { api, domainId: DOMAIN, account: writer(LEDGER) },
      { accountId: 'missing' },
    )

    await expect(attempt).rejects.toBeInstanceOf(IntentValidationError)
    await expect(attempt).rejects.toThrow(/no account missing in this domain/u)
  })

  it('passes any other failure on unchanged', async () => {
    const failure = new CustodyApiError(500, {})
    const { api } = stubApi({ failure })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { accountId: 'account-1' },
      ),
    ).rejects.toBe(failure)
  })
})

describe('resolveCustodyParty for an endpoint id', () => {
  it('returns the endpoint’s address and its destination tag', async () => {
    const { api, calls } = stubApi({
      endpoints: {
        'endpoint-1': {
          address: ADDRESS,
          ledgerId: LEDGER,
          parameters: { type: 'XRPL', destinationTag: 4242 },
        },
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { endpointId: 'endpoint-1' },
      ),
    ).resolves.toStrictEqual({ address: ADDRESS, destinationTag: 4242 })
    expect(calls).toStrictEqual([
      ['getEndpoint', { path: { domainId: DOMAIN, endpointId: 'endpoint-1' } }],
    ])
  })

  it.each([
    ['no parameters', undefined],
    ['null parameters', null],
    ['XRPL parameters without a tag', { type: 'XRPL' }],
    ['another ledger’s parameters', { type: 'Stellar' }],
  ])('returns no tag for an endpoint with %s', async (_name, parameters) => {
    const { api } = stubApi({
      endpoints: {
        'endpoint-1': { address: ADDRESS, ledgerId: LEDGER, parameters },
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { endpointId: 'endpoint-1' },
      ),
    ).resolves.toStrictEqual({ address: ADDRESS, destinationTag: undefined })
  })

  it('returns a tag of 0 as a tag', async () => {
    const { api } = stubApi({
      endpoints: {
        'endpoint-1': {
          address: ADDRESS,
          ledgerId: LEDGER,
          parameters: { type: 'XRPL', destinationTag: 0 },
        },
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { endpointId: 'endpoint-1' },
      ),
    ).resolves.toStrictEqual({ address: ADDRESS, destinationTag: 0 })
  })

  it('reads a null tag as no tag', async () => {
    const { api } = stubApi({
      endpoints: {
        'endpoint-1': {
          address: ADDRESS,
          ledgerId: LEDGER,
          parameters: { type: 'XRPL', destinationTag: null },
        },
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { endpointId: 'endpoint-1' },
      ),
    ).resolves.toStrictEqual({ address: ADDRESS, destinationTag: undefined })
  })

  it.each([
    ['negative', -1],
    ['beyond 32 bits', 2 ** 40],
    ['fractional', 1.5],
    ['a string', '4242'],
  ])('refuses an endpoint whose tag is %s', async (_name, destinationTag) => {
    const { api } = stubApi({
      endpoints: {
        'endpoint-1': {
          address: ADDRESS,
          ledgerId: LEDGER,
          parameters: { type: 'XRPL', destinationTag },
        },
      },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { endpointId: 'endpoint-1' },
      ),
    ).rejects.toThrow(/destination tag the ledger does not accept/u)
  })

  it('refuses an endpoint on a different ledger than the writer', async () => {
    const { api } = stubApi({
      endpoints: { 'endpoint-1': { address: ADDRESS, ledgerId: 'xrpl' } },
    })

    const attempt = resolveCustodyParty(
      { api, domainId: DOMAIN, account: writer(LEDGER) },
      { endpointId: 'endpoint-1' },
    )

    await expect(attempt).rejects.toBeInstanceOf(IntentValidationError)
    await expect(attempt).rejects.toThrow(
      /is on ledger xrpl, but rWriter is on xrpl-testnet/u,
    )
  })

  it('takes the endpoint as is when the writer names no ledger', async () => {
    const { api } = stubApi({
      endpoints: { 'endpoint-1': { address: ADDRESS, ledgerId: 'xrpl' } },
    })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer() },
        { endpointId: 'endpoint-1' },
      ),
    ).resolves.toMatchObject({ address: ADDRESS })
  })

  it('reports an endpoint Custody does not have', async () => {
    const { api } = stubApi({ endpoints: {} })

    await expect(
      resolveCustodyParty(
        { api, domainId: DOMAIN, account: writer(LEDGER) },
        { endpointId: 'missing' },
      ),
    ).rejects.toThrow(/no endpoint missing in this domain/u)
  })
})

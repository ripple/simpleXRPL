import { RippledError, Wallet } from 'xrpl'

import {
  IntentValidationError,
  MultiStepFailureError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type { LedgerRequest } from '../../../src/index.js'

import { sponsorshipClient } from './sponsorship-fixture.js'
import type { LedgerAnswer } from './sponsorship-fixture.js'

const SERVER_INFO = {
  result: {
    info: { validated_ledger: { reserve_base_xrp: 10, reserve_inc_xrp: 2 } },
  },
}

describe('Account.activate({ sponsored: true })', () => {
  it('creates the account on the operator reserve with 1 drop, and skips defaultRipple', async () => {
    const { client, wallets, submitted } = await sponsorshipClient()
    const created = client.account.create()
    await client.account.activate({
      destination: created.address,
      sponsored: true,
    })
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      TransactionType: 'Payment',
      Account: wallets[0].classicAddress,
      Destination: created.address,
      Amount: '1',
      Flags: 0x00080000,
    })
  })

  it('has the operator pay the defaultRipple fee when asked for it', async () => {
    const { client, wallets, submitted } = await sponsorshipClient()
    const created = client.account.create()
    await client.account.activate({
      destination: created.address,
      sponsored: true,
      defaultRipple: true,
    })
    expect(submitted[1]).toMatchObject({
      TransactionType: 'AccountSet',
      Account: created.address,
      Sponsor: wallets[0].classicAddress,
      SponsorFlags: 1,
    })
    expect(submitted[1].SponsorSignature).toBeDefined()
  })

  it('refuses an account that already exists, and a separate sponsor', async () => {
    const existing = Wallet.generate().classicAddress
    const { client, submitted } = await sponsorshipClient({
      handler(request: LedgerRequest) {
        if (request.command === 'ledger_entry' && 'account_root' in request) {
          return { result: { node: { LedgerEntryType: 'AccountRoot' } } }
        }
        return undefined
      },
    })
    await expect(
      client.account.activate({ destination: existing, sponsored: true }),
    ).rejects.toThrow(/already exists/u)
    await expect(
      client.account.activate(
        { destination: existing, sponsored: true },
        { sponsor: { account: Wallet.generate().classicAddress } },
      ),
    ).rejects.toBeInstanceOf(IntentValidationError)
    expect(submitted).toHaveLength(0)
  })
})

describe('Account.activate with the sponsor option', () => {
  /**
   * Answers `server_info`, for the default amount.
   *
   * @param request - The ledger request.
   * @returns The reserves, or nothing.
   */
  function reserves(request: LedgerRequest): LedgerAnswer {
    return request.command === 'server_info' ? SERVER_INFO : undefined
  }

  it('has a sponsor on this client pay both steps, co-signing each', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: reserves,
    })
    const sponsor = wallets[1].classicAddress
    const created = client.account.create()
    await client.account.activate(
      { destination: created.address },
      { sponsor: { account: sponsor } },
    )
    expect(submitted.map((tx) => String(tx.TransactionType))).toStrictEqual([
      'Payment',
      'AccountSet',
    ])
    expect(submitted[1]).toMatchObject({
      Account: created.address,
      Sponsor: sponsor,
      SponsorFlags: 1,
    })
    expect(submitted[1].SponsorSignature).toBeDefined()
  })

  it('refuses, before paying, a sponsor that could not co-sign the settings step', async () => {
    const { client, submitted } = await sponsorshipClient({ handler: reserves })
    const created = client.account.create()
    await expect(
      client.account.activate(
        { destination: created.address },
        // Not one of this client's accounts, and a new account has no budget.
        { sponsor: { account: Wallet.generate().classicAddress } },
      ),
    ).rejects.toBeInstanceOf(SignerCapabilityError)
    expect(submitted).toHaveLength(0)
  })

  it('refuses, before paying, a new account this client could not sign for', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: reserves,
    })
    await expect(
      client.account.activate(
        { destination: Wallet.generate().classicAddress },
        { sponsor: { account: wallets[1].classicAddress } },
      ),
    ).rejects.toThrow(/pass `defaultRipple: false`/u)
    expect(submitted).toHaveLength(0)
  })

  it('checks nothing more when the settings step is skipped', async () => {
    const outside = Wallet.generate().classicAddress
    const { client, submitted } = await sponsorshipClient({
      handler(request: LedgerRequest): LedgerAnswer {
        if (request.command === 'ledger_entry' && 'sponsorship' in request) {
          // The sponsor funded a budget for the operator.
          return {
            result: {
              node: { LedgerEntryType: 'Sponsorship', FeeAmount: '100' },
            },
          }
        }
        return reserves(request)
      },
    })
    await client.account.activate(
      { destination: Wallet.generate().classicAddress, defaultRipple: false },
      { sponsor: { account: outside } },
    )
    expect(submitted).toHaveLength(1)
    expect(submitted[0]).toMatchObject({
      TransactionType: 'Payment',
      Sponsor: outside,
    })
  })

  it('reports the payment that landed when the settings step then fails', async () => {
    let budgetReads = 0
    const { client, wallets, submitted } = await sponsorshipClient({
      handler(request: LedgerRequest): LedgerAnswer {
        if (request.command === 'ledger_entry' && 'sponsorship' in request) {
          budgetReads += 1
          // The checks before the payment, and the payment's own, pass; the
          // settings step's lookup then fails.
          if (budgetReads > 2) {
            throw new RippledError('Server is overloaded.', {
              error: 'slowDown',
            })
          }
        }
        return reserves(request)
      },
    })
    const created = client.account.create()
    let failure: unknown
    try {
      await client.account.activate(
        { destination: created.address },
        { sponsor: { account: wallets[1].classicAddress } },
      )
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(MultiStepFailureError)
    expect(submitted.map((tx) => String(tx.TransactionType))).toStrictEqual([
      'Payment',
    ])
    expect((failure as MultiStepFailureError).committed).toHaveLength(1)
  })
})

describe('Account.retrieve with sponsorship', () => {
  it('counts sponsorship into the reserve', async () => {
    const sponsor = Wallet.generate().classicAddress
    const { client } = await sponsorshipClient({
      handler(request) {
        if (request.command === 'server_info') {
          return SERVER_INFO
        }
        return {
          result: {
            account_data: {
              Account: 'rA',
              Balance: '50000000',
              Sequence: 1,
              OwnerCount: 3,
              Sponsor: sponsor,
              SponsoredOwnerCount: 1,
              SponsoringOwnerCount: 2,
              SponsoringAccountCount: 1,
            },
          },
        }
      },
    })
    const { data } = await client.account.retrieve()
    expect(data).toMatchObject({
      sponsor,
      ownerCount: 3,
      sponsoredOwnerCount: 1,
      sponsoringOwnerCount: 2,
      sponsoringAccountCount: 1,
      // No base (a sponsor holds it); 2 × (3 + 2 − 1); 10 × 1.
      reserve: { base: '0', owner: '8', sponsoring: '10', total: '18' },
    })
  })

  it('reports an unsponsored account as before', async () => {
    const { client } = await sponsorshipClient({
      handler(request) {
        if (request.command === 'server_info') {
          return SERVER_INFO
        }
        return {
          result: {
            account_data: {
              Account: 'rA',
              Balance: '50000000',
              Sequence: 1,
              OwnerCount: 2,
            },
          },
        }
      },
    })
    const { data } = await client.account.retrieve()
    expect(data.sponsor).toBeNull()
    expect(data.reserve).toStrictEqual({
      base: '10',
      owner: '4',
      sponsoring: '0',
      total: '14',
    })
  })
})

describe('Account.listSponsored', () => {
  it('pages through every marker and keeps only this side of a trust line', async () => {
    const { client, wallets } = await sponsorshipClient({
      handler(request) {
        if (request.command !== 'account_objects') {
          return undefined
        }
        expect(request.sponsored).toBe(true)
        if (request.marker === undefined) {
          // An empty first page with a marker is not the end.
          return { result: { account_objects: [], marker: 'm1' } }
        }
        return {
          result: {
            account_objects: [
              {
                LedgerEntryType: 'MPToken',
                index: 'A1',
                Sponsor: 'rSponsor',
              },
              {
                // This account is the low side, which is sponsored.
                LedgerEntryType: 'RippleState',
                index: 'B2',
                LowLimit: { issuer: wallets[0].classicAddress },
                LowSponsor: 'rLineSponsor',
              },
              {
                // This account is the high side, which is not.
                LedgerEntryType: 'RippleState',
                index: 'C3',
                LowLimit: { issuer: 'rOther' },
                LowSponsor: 'rLineSponsor',
              },
            ],
          },
        }
      },
    })
    const { data } = await client.account.listSponsored()
    expect(
      data.map(({ type, index, sponsor }) => ({ type, index, sponsor })),
    ).toStrictEqual([
      { type: 'MPToken', index: 'A1', sponsor: 'rSponsor' },
      { type: 'RippleState', index: 'B2', sponsor: 'rLineSponsor' },
    ])
  })
})

import type { Transaction } from 'xrpl'

import { createsOwnedEntry } from '../../../src/sponsorship/rules.js'

import type { LedgerAnswer, RequestHandler } from './sponsorship-fixture.js'
import {
  budgetEntry,
  sponsorshipClient,
  withBudget,
} from './sponsorship-fixture.js'

const ALICE = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'
const BOB = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'
const MPT_ID = '0000000100000000000000000000000000000000000000AB'

/** ALICE fee-only budget: no reserve allowance. */
const FEE_ONLY = budgetEntry({ RemainingOwnerCount: 0 })

describe('which writes are reserve-sponsored by default', () => {
  it.each<[string, Transaction, boolean | undefined]>([
    [
      'a holder opting in to an MPT',
      {
        TransactionType: 'MPTokenAuthorize',
        Account: ALICE,
        MPTokenIssuanceID: MPT_ID,
      },
      true,
    ],
    [
      'a holder giving up its MPToken',
      {
        TransactionType: 'MPTokenAuthorize',
        Account: ALICE,
        MPTokenIssuanceID: MPT_ID,
        Flags: 1,
      },
      false,
    ],
    [
      'an issuer authorizing a holder',
      {
        TransactionType: 'MPTokenAuthorize',
        Account: ALICE,
        MPTokenIssuanceID: MPT_ID,
        Holder: BOB,
      },
      false,
    ],
    [
      'a preauthorization',
      { TransactionType: 'DepositPreauth', Account: ALICE, Authorize: BOB },
      true,
    ],
    [
      'removing a preauthorization',
      { TransactionType: 'DepositPreauth', Account: ALICE, Unauthorize: BOB },
      false,
    ],
    [
      'deleting a signer list',
      { TransactionType: 'SignerListSet', Account: ALICE, SignerQuorum: 0 },
      false,
    ],
    [
      'a trust line limit of zero',
      {
        TransactionType: 'TrustSet',
        Account: ALICE,
        LimitAmount: { currency: 'USD', issuer: BOB, value: '0' },
      },
      false,
    ],
    [
      'a trust line limit (depends on the line)',
      {
        TransactionType: 'TrustSet',
        Account: ALICE,
        LimitAmount: { currency: 'USD', issuer: BOB, value: '100' },
      },
      undefined,
    ],
    [
      'an escrow',
      {
        TransactionType: 'EscrowCreate',
        Account: ALICE,
        Destination: BOB,
        Amount: '1',
        FinishAfter: 1,
      },
      true,
    ],
    ['an AccountSet', { TransactionType: 'AccountSet', Account: ALICE }, false],
  ])('%s', (_name, tx, expected) => {
    expect(createsOwnedEntry(tx)).toBe(expected)
  })

  it('sponsors only the fee of a write that creates nothing, so a fee-only budget pays for it', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: withBudget(FEE_ONLY),
    })
    await client.token.unauthorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: wallets[1].classicAddress } },
    )
    expect(submitted[0].SponsorFlags).toBe(1)
  })

  /**
   * ALICE client whose ledger holds a budget and the holder's (low) side of a
   * trust line.
   *
   * @param holderHoldsReserve - Whether the holder's side holds a reserve.
   * @returns The fixture.
   */
  async function withLine(
    holderHoldsReserve: boolean,
  ): ReturnType<typeof sponsorshipClient> {
    const holder = { address: '' }
    const budget = withBudget(budgetEntry())
    const handler: RequestHandler = (request): LedgerAnswer => {
      if (request.command === 'ledger_entry' && 'ripple_state' in request) {
        return {
          result: {
            node: {
              LedgerEntryType: 'RippleState',
              LowLimit: { issuer: holder.address, currency: 'USD', value: '1' },
              HighLimit: { issuer: BOB, currency: 'USD', value: '0' },
              // lsfLowReserve
              Flags: holderHoldsReserve ? 0x00010000 : 0,
            },
          },
        }
      }
      return budget(request)
    }
    const fixture = await sponsorshipClient({ handler })
    holder.address = fixture.wallets[1].classicAddress
    return fixture
  }

  it.each([
    [true, 1],
    [false, 3],
  ])(
    'sponsors a trust line reserve only when the holder side holds none (holds one: %s)',
    async (holds, flags) => {
      const { client, wallets, submitted } = await withLine(holds)
      const [issuer, holder] = wallets
      await client.iou.issue(
        { ticker: 'USD', holder: holder.classicAddress },
        { sponsor: { account: issuer.classicAddress } },
      )
      // The issuer's AccountSet, then the holder's TrustSet.
      expect(submitted[1].TransactionType).toBe('TrustSet')
      expect(submitted[1].SponsorFlags).toBe(flags)
    },
  )
})

import { SponsorshipSetFlags, SponsorshipTransferFlags, Wallet } from 'xrpl'

import {
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type { LedgerRequest } from '../../../src/index.js'

import {
  budgetEntry,
  sponsorshipClient,
  withBudget,
} from './sponsorship-fixture.js'
import type { LedgerAnswer, RequestHandler } from './sponsorship-fixture.js'

const OBJECT_ID = 'CD'.repeat(32)

/**
 * A handler answering each request kind from a table, and nothing else.
 *
 * @param answers - The answer for each kind of request.
 * @param answers.budget - The `Sponsorship` entry.
 * @param answers.accountRoot - The `AccountRoot` entry.
 * @param answers.entry - Any other entry, by index.
 * @param answers.accountInfo - The `account_info` data.
 * @param answers.objects - The `account_objects` page.
 * @returns The handler.
 */
function answering(answers: {
  budget?: Record<string, unknown>
  accountRoot?: Record<string, unknown>
  entry?: Record<string, unknown>
  accountInfo?: Record<string, unknown>
  objects?: ReadonlyArray<Record<string, unknown>>
}): RequestHandler {
  return (request: LedgerRequest): LedgerAnswer => {
    if (request.command === 'server_info') {
      return {
        result: {
          info: {
            validated_ledger: { reserve_base_xrp: 1, reserve_inc_xrp: 0.2 },
          },
        },
      }
    }
    if (request.command === 'account_info' && answers.accountInfo) {
      return { result: { account_data: answers.accountInfo } }
    }
    if (request.command === 'account_objects' && answers.objects) {
      return { result: { account_objects: answers.objects } }
    }
    if (request.command !== 'ledger_entry') {
      return undefined
    }
    let node = answers.entry
    if ('sponsorship' in request) {
      node = answers.budget
    } else if ('account_root' in request) {
      node = answers.accountRoot
    }
    return node === undefined ? undefined : { result: { node } }
  }
}

describe('Sponsorship budgets', () => {
  it('create funds a budget and names it', async () => {
    let created = false
    const { client, wallets, submitted } = await sponsorshipClient({
      handler(request) {
        if (!created) {
          return undefined
        }
        return withBudget(budgetEntry())(request)
      },
    })
    const sponsee = Wallet.generate().classicAddress
    const pending = client.sponsorship.create({
      sponsee,
      feeBudget: '1.5',
      maxFeeDrops: '200',
      reserveCount: 3,
      requireSignForReserve: true,
      requireSignForFee: false,
    })
    // The budget appears once the write lands.
    created = true
    const result = await pending
    expect(submitted[0]).toMatchObject({
      TransactionType: 'SponsorshipSet',
      Account: wallets[0].classicAddress,
      Sponsee: sponsee,
      FeeAmountDelta: '1500000',
      MaxFee: '200',
      RemainingOwnerCountDelta: 3,
      Flags: SponsorshipSetFlags.tfSponsorshipSetRequireSignForReserve,
    })
    expect(result.intent.sponsorshipID).toBe('AB'.repeat(32))
  })

  it('create refuses an empty budget, a negative one, and a pair that has one', async () => {
    const sponsee = Wallet.generate().classicAddress
    const none = await sponsorshipClient()
    await expect(none.client.sponsorship.create({ sponsee })).rejects.toThrow(
      /feeBudget`, a `reserveCount`, or both/u,
    )
    await expect(
      none.client.sponsorship.create({ sponsee, feeBudget: '-1' }),
    ).rejects.toThrow(/positive/u)
    const existing = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    await expect(
      existing.client.sponsorship.create({ sponsee, reserveCount: 1 }),
    ).rejects.toThrow(/sponsorship.update/u)
  })

  it('update sends signed deltas and set/clear flags, and needs a change', async () => {
    const { client, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    const sponsee = Wallet.generate().classicAddress
    await client.sponsorship.update({
      sponsee,
      feeBudgetDelta: '-0.25',
      reserveCountDelta: -2,
      maxFeeDrops: '0',
      requireSignForFee: true,
      requireSignForReserve: false,
    })
    expect(submitted[0]).toMatchObject({
      FeeAmountDelta: '-250000',
      RemainingOwnerCountDelta: -2,
      MaxFee: '0',
      Flags:
        SponsorshipSetFlags.tfSponsorshipSetRequireSignForFee +
        SponsorshipSetFlags.tfSponsorshipClearRequireSignForReserve,
    })
    await expect(client.sponsorship.update({ sponsee })).rejects.toThrow(
      /at least one change/u,
    )
  })

  it('update points at create when there is no budget', async () => {
    const { client } = await sponsorshipClient()
    await expect(
      client.sponsorship.update({
        sponsee: Wallet.generate().classicAddress,
        reserveCountDelta: 1,
      }),
    ).rejects.toThrow(/sponsorship.create/u)
  })

  it('delete names the other side by role', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    const other = Wallet.generate().classicAddress
    await client.sponsorship.delete({ sponsee: other })
    await client.sponsorship.delete({ sponsor: other })
    expect(submitted[0]).toMatchObject({
      Account: wallets[0].classicAddress,
      Sponsee: other,
      Flags: SponsorshipSetFlags.tfDeleteObject,
    })
    expect(submitted[1]).toMatchObject({
      CounterpartySponsor: other,
      Flags: SponsorshipSetFlags.tfDeleteObject,
    })
    await expect(client.sponsorship.delete({})).rejects.toBeInstanceOf(
      IntentValidationError,
    )
  })

  it('retrieve and list shape the budget', async () => {
    const sponsee = Wallet.generate().classicAddress
    const owner = Wallet.generate().classicAddress
    const entry = budgetEntry({
      Owner: owner,
      Sponsee: sponsee,
      MaxFee: '500',
      Flags: 0x00020000,
    })
    const { client } = await sponsorshipClient({
      handler: answering({
        budget: entry,
        objects: [entry, budgetEntry({ Owner: sponsee, Sponsee: owner })],
      }),
    })
    const { data } = await client.sponsorship.retrieve({
      sponsee,
      sponsor: owner,
    })
    expect(data).toStrictEqual({
      sponsorshipID: 'AB'.repeat(32),
      sponsor: owner,
      sponsee,
      feeBudget: '1',
      maxFeeDrops: '500',
      reserveCount: 5,
      requireSignForFee: false,
      requireSignForReserve: true,
    })
    const asSponsor = await client.sponsorship.list({ account: owner })
    expect(asSponsor.data.map((budget) => budget.sponsee)).toStrictEqual([
      sponsee,
    ])
    const asSponsee = await client.sponsorship.list({
      account: owner,
      role: 'sponsee',
    })
    expect(asSponsee.data.map((budget) => budget.sponsor)).toStrictEqual([
      sponsee,
    ])
  })
})

describe('Sponsorship.transfer and end', () => {
  it('transfer creates an entry sponsorship from a budget', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: answering({
        budget: budgetEntry(),
        entry: { LedgerEntryType: 'MPToken', Account: 'rOwner' },
      }),
    })
    await client.sponsorship.transfer({
      sponsor: wallets[1].classicAddress,
      objectID: OBJECT_ID,
    })
    expect(submitted[0]).toMatchObject({
      TransactionType: 'SponsorshipTransfer',
      ObjectID: OBJECT_ID,
      Flags: SponsorshipTransferFlags.tfSponsorshipCreate,
      Sponsor: wallets[1].classicAddress,
      SponsorFlags: 2,
    })
    expect(submitted[0].SponsorSignature).toBeUndefined()
  })

  it('transfer of an account always has the sponsor co-sign, and reassigns', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: answering({
        budget: budgetEntry(),
        accountRoot: { LedgerEntryType: 'AccountRoot', Sponsor: 'rOld' },
      }),
    })
    await client.sponsorship.transfer({ sponsor: wallets[1].classicAddress })
    expect(submitted[0].Flags).toBe(
      SponsorshipTransferFlags.tfSponsorshipReassign,
    )
    expect(submitted[0].SponsorSignature).toBeDefined()
  })

  it('transfer refuses a sponsor that already holds it, or cannot co-sign', async () => {
    const { client, wallets } = await sponsorshipClient({
      handler: answering({
        accountRoot: {
          LedgerEntryType: 'AccountRoot',
          Sponsor: Wallet.generate().classicAddress,
        },
      }),
    })
    await expect(
      client.sponsorship.transfer({
        sponsor: Wallet.generate().classicAddress,
      }),
    ).rejects.toBeInstanceOf(SignerCapabilityError)
    const held = await sponsorshipClient({
      handler: answering({
        accountRoot: { LedgerEntryType: 'AccountRoot', Sponsor: 'rSame' },
      }),
    })
    await expect(
      held.client.sponsorship.transfer({ sponsor: 'rSame' }),
    ).rejects.toThrow(/already holds/u)
    expect(wallets).toHaveLength(2)
  })

  it('end by the sponsor names the sponsee and checks it can carry the reserve', async () => {
    const sponsee = Wallet.generate().classicAddress
    const fixture = await sponsorshipClient({
      handler: (request): LedgerAnswer =>
        answering({
          accountRoot: {
            LedgerEntryType: 'AccountRoot',
            Sponsor: fixture.wallets[0].classicAddress,
          },
          accountInfo: {
            Account: sponsee,
            Balance: '5000000',
            Sequence: 1,
            OwnerCount: 0,
            Sponsor: fixture.wallets[0].classicAddress,
          },
        })(request),
    })
    await fixture.client.sponsorship.end({ sponsee })
    expect(fixture.submitted[0]).toMatchObject({
      TransactionType: 'SponsorshipTransfer',
      Flags: SponsorshipTransferFlags.tfSponsorshipEnd,
      Sponsee: sponsee,
    })
    expect(fixture.submitted[0].Sponsor).toBeUndefined()
  })

  it('end refuses when the sponsee would fall below its reserve', async () => {
    const sponsee = Wallet.generate().classicAddress
    const fixture = await sponsorshipClient({
      handler: (request): LedgerAnswer =>
        answering({
          accountRoot: {
            LedgerEntryType: 'AccountRoot',
            Sponsor: fixture.wallets[0].classicAddress,
          },
          accountInfo: {
            Account: sponsee,
            Balance: '1',
            Sequence: 1,
            OwnerCount: 0,
            Sponsor: fixture.wallets[0].classicAddress,
          },
        })(request),
    })
    await expect(fixture.client.sponsorship.end({ sponsee })).rejects.toThrow(
      /holds 0.000001 XRP but would need 1 XRP.*send it 0.999999 XRP/u,
    )
    expect(fixture.submitted).toHaveLength(0)
  })

  it('end refuses what the caller does not sponsor', async () => {
    const { client } = await sponsorshipClient({
      handler: answering({
        accountRoot: {
          LedgerEntryType: 'AccountRoot',
          Sponsor: 'rSomeoneElse',
        },
      }),
    })
    await expect(
      client.sponsorship.end({ sponsee: Wallet.generate().classicAddress }),
    ).rejects.toThrow(/is not sponsored by/u)
  })
})

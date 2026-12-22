import { RippledError } from 'xrpl'

import type { LedgerRequest } from '../../../src/index.js'

import { budgetEntry, sponsorshipClient } from './sponsorship-fixture.js'
import type { LedgerAnswer, RequestHandler } from './sponsorship-fixture.js'

const MPT_ID = '0000000100000000000000000000000000000000000000AB'

/**
 * A handler holding one budget, found only by its own sponsor and sponsee,
 * the way a ledger keys it.
 *
 * @param pair - Reads the budget's sponsor and sponsee once the client's
 * accounts exist.
 * @returns The handler.
 */
function budgetBetween(
  pair: () => { sponsor: string; sponsee: string },
): RequestHandler {
  return (request: LedgerRequest): LedgerAnswer => {
    if (request.command !== 'ledger_entry' || !('sponsorship' in request)) {
      return undefined
    }
    const { sponsor, sponsee } = pair()
    const asked = request.sponsorship as { sponsor: string; sponsee: string }
    if (asked.sponsor !== sponsor || asked.sponsee !== sponsee) {
      return undefined
    }
    return {
      result: { node: budgetEntry({ Owner: sponsor, Sponsee: sponsee }) },
    }
  }
}

/**
 * A handler whose budget lookups fail the way a busy server's do.
 *
 * @returns The handler.
 */
function busyServer(): RequestHandler {
  return (request: LedgerRequest): LedgerAnswer => {
    if (request.command === 'ledger_entry' && 'sponsorship' in request) {
      throw new RippledError('Server is overloaded.', { error: 'slowDown' })
    }
    return undefined
  }
}

describe('looking up a sponsorship budget', () => {
  it('asks for the budget the sponsor funded for the account making the write', async () => {
    const accounts = { sponsor: '', sponsee: '' }
    const { client, wallets, submitted, requests } = await sponsorshipClient({
      handler: budgetBetween(() => accounts),
    })
    accounts.sponsee = wallets[0].classicAddress
    accounts.sponsor = wallets[1].classicAddress

    await client.token.authorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: accounts.sponsor } },
    )

    expect(requests).toContainEqual(
      expect.objectContaining({
        command: 'ledger_entry',
        sponsorship: { sponsor: accounts.sponsor, sponsee: accounts.sponsee },
      }),
    )
    // The budget was found: no signature from the sponsor.
    expect(submitted[0].SponsorSignature).toBeUndefined()
  })

  it('does not draw on a budget that runs the other way', async () => {
    const accounts = { sponsor: '', sponsee: '' }
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: budgetBetween(() => accounts),
    })
    // The account making the write funded a budget for its sponsor.
    accounts.sponsor = wallets[0].classicAddress
    accounts.sponsee = wallets[1].classicAddress

    const result = await client.token.authorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: wallets[1].classicAddress } },
    )

    expect(submitted[0].SponsorSignature).toBeDefined()
    expect(result.sponsorship?.source).toBe('cosigned')
  })

  it('does not take a server error for a missing budget on a sponsored write', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: busyServer(),
    })

    await expect(
      client.account.set(
        { domain: 'example.com' },
        { sponsor: { account: wallets[1].classicAddress } },
      ),
    ).rejects.toThrow(new RippledError('Server is overloaded.'))
    // Not co-signed and sent as if no budget governed the pair.
    expect(submitted).toHaveLength(0)
  })

  it('does not fund a second time when it cannot tell whether a budget exists', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: busyServer(),
    })
    const sponsee = wallets[1].classicAddress

    await expect(
      client.sponsorship.create({ sponsee, feeBudget: '1' }),
    ).rejects.toBeInstanceOf(RippledError)
    await expect(
      client.sponsorship.update({ sponsee, feeBudgetDelta: '1' }),
    ).rejects.toBeInstanceOf(RippledError)
    expect(submitted).toHaveLength(0)
  })

  it('does not take a server error for a missing entry when moving a reserve', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler(request: LedgerRequest): LedgerAnswer {
        if (request.command === 'ledger_entry') {
          throw new RippledError('Ledger not found.', { error: 'lgrNotFound' })
        }
        return undefined
      },
    })

    await expect(
      client.sponsorship.transfer({ sponsor: wallets[1].classicAddress }),
    ).rejects.toBeInstanceOf(RippledError)
    expect(submitted).toHaveLength(0)
  })
})

import { Wallet } from 'xrpl'

import { IntentValidationError } from '../../../src/index.js'

import {
  budgetEntry,
  sponsorshipClient,
  withBudget,
} from './sponsorship-fixture.js'

describe('refusing sponsored writes that cannot work, before anything is sent', () => {
  it('checks a co-signed write against the budget that still pays its fee', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      // lsfSponsorshipRequireSignForFee, and a cap below the 12-drop fee.
      handler: withBudget(budgetEntry({ Flags: 0x00010000, MaxFee: '10' })),
    })
    await expect(
      client.account.set(
        { domain: 'example.com' },
        { sponsor: { account: wallets[1].classicAddress } },
      ),
    ).rejects.toThrow(/per-transaction cap of 10 drops/u)
    expect(submitted).toHaveLength(0)
  })

  it('refuses a sponsored activation whose defaultRipple step could not be signed', async () => {
    const { client, submitted } = await sponsorshipClient()
    await expect(
      client.account.activate({
        // Not one of this client's accounts, so it cannot sign the AccountSet.
        destination: Wallet.generate().classicAddress,
        sponsored: true,
        defaultRipple: true,
      }),
    ).rejects.toBeInstanceOf(IntentValidationError)
    expect(submitted).toHaveLength(0)
  })
})

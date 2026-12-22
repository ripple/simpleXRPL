import { encodeForSigningSponsor } from 'ripple-binary-codec'
import { verify } from 'ripple-keypairs'
import { Wallet, encode, verifySignature } from 'xrpl'
import type { Transaction } from 'xrpl'

import {
  IntentValidationError,
  SignerCapabilityError,
  submitTransactionAsync,
} from '../../../src/index.js'
import type {
  Account,
  Custodian,
  SubmissionHandle,
  SubmissionResult,
  TransactorType,
} from '../../../src/index.js'

import {
  budgetEntry,
  sponsorshipClient,
  withBudget,
} from './sponsorship-fixture.js'

const MPT_ID = '0000000100000000000000000000000000000000000000AB'

describe('the sponsor option', () => {
  it('has a sponsor on this client co-sign when no budget covers the write', async () => {
    const { client, wallets, submitted, autofilled } = await sponsorshipClient()
    const [sponsee, sponsor] = wallets
    await client.account.set(
      { domain: 'example.com' },
      { sponsor: { account: sponsor.classicAddress } },
    )
    const [tx] = submitted
    expect(tx.Account).toBe(sponsee.classicAddress)
    expect(tx.Sponsor).toBe(sponsor.classicAddress)
    // AccountSet creates nothing, so only the fee is sponsored by default.
    expect(tx.SponsorFlags).toBe(1)
    // A single sponsor signature adds no fee.
    expect(autofilled[0].signersCount).toBeUndefined()
    const signature = tx.SponsorSignature as {
      SigningPubKey: string
      TxnSignature: string
    }
    expect(signature.SigningPubKey).toBe(sponsor.publicKey)
    const { SponsorSignature: _ignored, ...signed } = tx
    expect(
      verify(
        encodeForSigningSponsor(signed),
        signature.TxnSignature,
        sponsor.publicKey,
      ),
    ).toBe(true)
  })

  it('draws on a budget with no co-signature', async () => {
    const { client, wallets, submitted, autofilled } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    await client.token.authorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: wallets[1].classicAddress } },
    )
    const [tx] = submitted
    expect(tx.Sponsor).toBe(wallets[1].classicAddress)
    // Opting in creates an MPToken: fee and reserve by default.
    expect(tx.SponsorFlags).toBe(3)
    expect(tx.SponsorSignature).toBeUndefined()
    expect(autofilled[0].signersCount).toBeUndefined()
  })

  it('reports a budget-paid write on its result', async () => {
    const { client, wallets } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    const result = await client.token.authorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: wallets[1].classicAddress } },
    )
    expect(result.sponsorship).toStrictEqual({
      sponsor: wallets[1].classicAddress,
      feePaid: true,
      reserveCovered: true,
      source: 'pool',
    })
  })

  it('reports a co-signed write on its result', async () => {
    const { client, wallets } = await sponsorshipClient()
    const result = await client.account.set(
      { domain: 'example.com' },
      { sponsor: { account: wallets[1].classicAddress } },
    )
    expect(result.sponsorship).toStrictEqual({
      sponsor: wallets[1].classicAddress,
      feePaid: true,
      reserveCovered: false,
      source: 'cosigned',
    })
  })

  it('reports nothing on an unsponsored write', async () => {
    const { client } = await sponsorshipClient()
    const result = await client.account.set({ domain: 'example.com' })
    expect(result).not.toHaveProperty('sponsorship')
  })

  it('co-signs when the budget requires the signature for what the write draws', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      // lsfSponsorshipRequireSignForFee
      handler: withBudget(budgetEntry({ Flags: 0x00010000 })),
    })
    await client.account.set(
      { domain: 'example.com' },
      { sponsor: { account: wallets[1].classicAddress } },
    )
    const [tx] = submitted
    const signature = tx.SponsorSignature as {
      SigningPubKey: string
      TxnSignature: string
    }
    expect(signature.SigningPubKey).toBe(wallets[1].publicKey)
    const { SponsorSignature: _ignored, ...signed } = tx
    expect(
      verify(
        encodeForSigningSponsor(signed),
        signature.TxnSignature,
        wallets[1].publicKey,
      ),
    ).toBe(true)
    // The account's own signature still holds with the sponsor's added.
    expect(verifySignature(encode(tx as unknown as Transaction))).toBe(true)
  })

  it('refuses a write a budget cannot pay for, instead of failing on the ledger', async () => {
    const empty = await sponsorshipClient({
      handler: withBudget(budgetEntry({ FeeAmount: undefined })),
    })
    await expect(
      empty.client.account.set(
        { domain: 'example.com' },
        { sponsor: { account: empty.wallets[1].classicAddress } },
      ),
    ).rejects.toThrow(/no fee budget left/u)

    const capped = await sponsorshipClient({
      handler: withBudget(budgetEntry({ MaxFee: '10' })),
    })
    await expect(
      capped.client.account.set(
        { domain: 'example.com' },
        { sponsor: { account: capped.wallets[1].classicAddress } },
      ),
    ).rejects.toThrow(/per-transaction cap of 10 drops/u)
    expect(capped.submitted).toHaveLength(0)

    const noAllowance = await sponsorshipClient({
      handler: withBudget(budgetEntry({ RemainingOwnerCount: 0 })),
    })
    await expect(
      noAllowance.client.token.authorize(
        { mptIssuanceId: MPT_ID },
        { sponsor: { account: noAllowance.wallets[1].classicAddress } },
      ),
    ).rejects.toThrow(/no reserve allowance left/u)
  })

  it('refuses a sponsor that cannot co-sign when there is no budget', async () => {
    const { client, submitted } = await sponsorshipClient()
    await expect(
      client.account.set(
        { domain: 'example.com' },
        { sponsor: { account: Wallet.generate().classicAddress } },
      ),
    ).rejects.toBeInstanceOf(SignerCapabilityError)
    expect(submitted).toHaveLength(0)
  })

  it('refuses a reserve the protocol does not let a sponsor hold', async () => {
    const { client, wallets } = await sponsorshipClient()
    await expect(
      client.xrp.cancelOffer(
        { offerSequence: 7 },
        { sponsor: { account: wallets[1].classicAddress, reserve: true } },
      ),
    ).rejects.toThrow(/reserve of a OfferCancel cannot be sponsored/u)
  })

  it('refuses an account sponsoring itself, and an option that sponsors nothing', async () => {
    const { client, wallets } = await sponsorshipClient()
    await expect(
      client.account.set(
        { domain: 'example.com' },
        { sponsor: { account: wallets[0].classicAddress } },
      ),
    ).rejects.toBeInstanceOf(IntentValidationError)
    await expect(
      client.account.set(
        { domain: 'example.com' },
        {
          sponsor: {
            account: wallets[1].classicAddress,
            fee: false,
            reserve: false,
          },
        },
      ),
    ).rejects.toThrow(/fee, the reserve, or both/u)
  })

  it('leaves IOU.issue steps the sponsor submits itself unsponsored', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
    })
    const [issuer, holder] = wallets
    await client.iou.issue(
      { ticker: 'USD', holder: holder.classicAddress },
      { sponsor: { account: issuer.classicAddress } },
    )
    // AccountSet by the issuer, then the holder's TrustSet.
    expect(submitted[0].Sponsor).toBeUndefined()
    expect(submitted[1].Account).toBe(holder.classicAddress)
    expect(submitted[1].Sponsor).toBe(issuer.classicAddress)
  })
})

describe('the sponsorship summary on other paths', () => {
  /** A custodian that records what it is handed and reports success. */
  interface RecordingCustodian extends Custodian {
    readonly handed: Transaction[]
    cancelled: number
  }

  /**
   * Build a custodian holding one account.
   *
   * @param kind - Which backend it stands in for.
   * @param nativeOps - The transactors it takes natively.
   * @returns The custodian.
   */
  function recordingCustodian(
    kind: 'ripple-custody' | 'palisade-custody',
    nativeOps: readonly TransactorType[],
  ): RecordingCustodian {
    const address = Wallet.generate().classicAddress
    const source = kind === 'ripple-custody' ? 'custody' : 'palisade'
    const result = (): SubmissionResult => ({
      source,
      response: {},
      intent: undefined,
      txHash: 'H',
    })
    const custodian: RecordingCustodian = {
      kind,
      handed: [],
      cancelled: 0,
      primary: { address },
      capabilities: () => ({ nativeOps: new Set(nativeOps), allowRaw: true }),
      listAccounts: async (): Promise<Account[]> => [
        { address, signer: custodian },
      ],
      async sign(): Promise<never> {
        throw new Error('not used')
      },
      async submitAndWait(tx): Promise<SubmissionResult> {
        custodian.handed.push(tx)
        return result()
      },
      async submitAsync(tx): Promise<SubmissionHandle> {
        custodian.handed.push(tx)
        return {
          kind,
          id: 'intent-1',
          custodian,
          poll: async () => result(),
          wait: async () => result(),
          async cancel(): Promise<void> {
            custodian.cancelled += 1
          },
        }
      },
    }
    return custodian
  }

  const POOL = { feePaid: true, reserveCovered: false, source: 'pool' }

  it('reports a native Ripple Custody order', async () => {
    const custodian = recordingCustodian('ripple-custody', ['AccountSet'])
    const { client, wallets } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
      extraSigners: [custodian],
    })
    const result = await client.account.set(
      { domain: 'example.com' },
      {
        from: custodian.primary.address,
        sponsor: { account: wallets[0].classicAddress },
      },
    )
    expect(custodian.handed[0].Sponsor).toBe(wallets[0].classicAddress)
    expect(result.source).toBe('custody')
    expect(result.sponsorship).toStrictEqual({
      sponsor: wallets[0].classicAddress,
      ...POOL,
    })
  })

  it('reports a raw-signed Palisade write', async () => {
    const custodian = recordingCustodian('palisade-custody', ['AccountSet'])
    const { client, wallets } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
      extraSigners: [custodian],
    })
    const result = await client.account.set(
      { domain: 'example.com' },
      {
        from: custodian.primary.address,
        sponsor: { account: wallets[0].classicAddress },
      },
    )
    expect(result.source).toBe('palisade')
    expect(result.sponsorship).toStrictEqual({
      sponsor: wallets[0].classicAddress,
      ...POOL,
    })
  })

  it('reports an asynchronous submission on its handle and results', async () => {
    const custodian = recordingCustodian('ripple-custody', ['AccountSet'])
    const { client, wallets } = await sponsorshipClient({
      handler: withBudget(budgetEntry()),
      extraSigners: [custodian],
    })
    const sponsor = wallets[0].classicAddress
    const account = client.resolveAccount(custodian.primary.address)

    const handle = await submitTransactionAsync(client, {
      transaction: {
        TransactionType: 'AccountSet',
        Account: account.address,
        Domain: '6578616D706C652E636F6D',
      },
      account,
      sponsor: { account: sponsor },
    })

    const summary = { sponsor, ...POOL }
    expect(handle.id).toBe('intent-1')
    expect(handle.sponsorship).toStrictEqual(summary)
    expect((await handle.poll()).sponsorship).toStrictEqual(summary)
    expect((await handle.wait()).sponsorship).toStrictEqual(summary)
    await handle.cancel?.()
    expect(custodian.cancelled).toBe(1)
  })

  it('leaves an unsponsored asynchronous handle as the custodian gave it', async () => {
    const custodian = recordingCustodian('ripple-custody', ['AccountSet'])
    const { client } = await sponsorshipClient({ extraSigners: [custodian] })
    const account = client.resolveAccount(custodian.primary.address)

    const handle = await submitTransactionAsync(client, {
      transaction: { TransactionType: 'AccountSet', Account: account.address },
      account,
    })

    expect(handle.sponsorship).toBeUndefined()
    expect(await handle.wait()).not.toHaveProperty('sponsorship')
  })
})

describe('what a budget asks of the sponsor', () => {
  /** `lsfSponsorshipRequireSignForFee` and `…ForReserve`. */
  const REQUIRE_SIGN_FOR_FEE = 0x00010000
  const REQUIRE_SIGN_FOR_RESERVE = 0x00020000

  it('takes no signature for a fee when only the reserve requires one', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry({ Flags: REQUIRE_SIGN_FOR_RESERVE })),
    })
    await client.account.set(
      { domain: 'example.com' },
      { sponsor: { account: wallets[1].classicAddress } },
    )
    expect(submitted[0].SponsorFlags).toBe(1)
    expect(submitted[0].SponsorSignature).toBeUndefined()
  })

  it('takes no signature for a reserve when only the fee requires one', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry({ Flags: REQUIRE_SIGN_FOR_FEE })),
    })
    await client.token.authorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: wallets[1].classicAddress, fee: false } },
    )
    expect(submitted[0].SponsorFlags).toBe(2)
    expect(submitted[0].SponsorSignature).toBeUndefined()
  })

  it('takes the signature for a reserve that requires one', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      handler: withBudget(budgetEntry({ Flags: REQUIRE_SIGN_FOR_RESERVE })),
    })
    const result = await client.token.authorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: wallets[1].classicAddress } },
    )
    expect(submitted[0].SponsorFlags).toBe(3)
    expect(submitted[0].SponsorSignature).toBeDefined()
    expect(result.sponsorship?.source).toBe('cosigned')
  })

  it('says how to go on when a fee-only budget meets a write that creates an entry', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      // Funded with a fee budget and no reserve allowance.
      handler: withBudget(budgetEntry({ RemainingOwnerCount: undefined })),
    })
    const sponsor = wallets[1].classicAddress
    await expect(
      client.token.authorize(
        { mptIssuanceId: MPT_ID },
        { sponsor: { account: sponsor } },
      ),
    ).rejects.toThrow(
      /or pass `reserve: false` for the account to hold this MPTokenAuthorize's reserve itself\./u,
    )
    expect(submitted).toHaveLength(0)

    // The advice works: the budget pays the fee, the account holds the reserve.
    await client.token.authorize(
      { mptIssuanceId: MPT_ID },
      { sponsor: { account: sponsor, reserve: false } },
    )
    expect(submitted[0].SponsorFlags).toBe(1)
  })

  it('refuses a fee above what the budget has left', async () => {
    const { client, wallets, submitted } = await sponsorshipClient({
      // The fixture's fee is 12 drops.
      handler: withBudget(budgetEntry({ FeeAmount: '5' })),
    })
    await expect(
      client.account.set(
        { domain: 'example.com' },
        { sponsor: { account: wallets[1].classicAddress } },
      ),
    ).rejects.toThrow(/more than the 5 drops left/u)
    expect(submitted).toHaveLength(0)
  })

  it('refuses a sponsor whose signer cannot co-sign', async () => {
    const address = Wallet.generate().classicAddress
    const custodian: Custodian = {
      kind: 'ripple-custody',
      primary: { address },
      capabilities: () => ({ nativeOps: new Set(), allowRaw: false }),
      listAccounts: async (): Promise<Account[]> => [
        { address, signer: custodian },
      ],
      async sign(): Promise<never> {
        throw new Error('not used')
      },
      async submitAndWait(): Promise<never> {
        throw new Error('not used')
      },
      async submitAsync(): Promise<never> {
        throw new Error('not used')
      },
    }
    const { client, submitted } = await sponsorshipClient({
      extraSigners: [custodian],
    })
    const refused = client.account.set(
      { domain: 'example.com' },
      { sponsor: { account: address } },
    )
    await expect(refused).rejects.toBeInstanceOf(SignerCapabilityError)
    await expect(refused).rejects.toThrow(
      /its ripple-custody signer cannot co-sign as a sponsor/u,
    )
    expect(submitted).toHaveLength(0)
  })
})

import { encodeForSigningSponsor } from 'ripple-binary-codec'
import { verify } from 'ripple-keypairs'
import { Wallet } from 'xrpl'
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
    expect(submitted[0].SponsorSignature).toBeDefined()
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

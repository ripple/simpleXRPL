import { Wallet } from 'xrpl'

import {
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'

import { batchClient, failureOf, sorted } from './batch-fixture.js'
import type { BatchFixture } from './batch-fixture.js'

const MPT_ID = '0000000100000000000000000000000000000000000000AB'

/** `SponsorFlags.spfSponsorReserve`. */
const SPF_SPONSOR_RESERVE = 0x2

/** A budget with reserve allowance left. */
const BUDGET = {
  LedgerEntryType: 'Sponsorship',
  Flags: 0,
  FeeAmount: '0',
  RemainingOwnerCount: 5,
}

/**
 * Submit a Batch from the first account where the second authorizes a token,
 * sponsored by `sponsor`, and the first pays it 1 XRP.
 *
 * @param fixture - The client.
 * @param sponsor - The sponsor.
 * @returns The submitted Batch's result.
 */
async function sponsoredAuthorize(
  fixture: BatchFixture,
  sponsor: string,
): Promise<unknown> {
  const [submitter, holder] = fixture.addresses
  return fixture.client.batch.submit(
    'allOrNothing',
    (op) => [
      op.token.authorize(
        { mptIssuanceId: MPT_ID },
        { from: holder, sponsor: { account: sponsor } },
      ),
      op.xrp.transfer({ to: holder, amount: '1' }),
    ],
    { from: submitter },
  )
}

describe('a sponsor on a batched operation', () => {
  it('draws the reserve from a budget, with no signature from the sponsor', async () => {
    const fixture = await batchClient({ signerCount: 3, budget: BUDGET })
    const [, holder, sponsor] = fixture.addresses

    await sponsoredAuthorize(fixture, sponsor)

    const batch = fixture.ledger.lastBatch()
    const inner = batch.RawTransactions[0].RawTransaction
    expect(inner).toMatchObject({
      Account: holder,
      Sponsor: sponsor,
      SponsorFlags: SPF_SPONSOR_RESERVE,
    })
    expect(inner.SponsorSignature).toBeUndefined()
    // Only the holder co-signs.
    expect(
      batch.BatchSigners?.map((entry) => entry.BatchSigner.Account),
    ).toStrictEqual([holder])
    expect(fixture.ledger.autofills.at(-1)?.signersCount).toBe(1)
  })

  it('has a sponsor with no budget sign the Batch', async () => {
    const fixture = await batchClient({ signerCount: 3 })
    const [, holder, sponsor] = fixture.addresses

    await sponsoredAuthorize(fixture, sponsor)

    const batch = fixture.ledger.lastBatch()
    const inner = batch.RawTransactions[0].RawTransaction
    expect(inner.Sponsor).toBe(sponsor)
    // An empty placeholder: the sponsor's signature is in BatchSigners.
    expect(inner.SponsorSignature).toStrictEqual({ SigningPubKey: '' })
    expect(
      sorted(
        batch.BatchSigners?.map((entry) => entry.BatchSigner.Account) ?? [],
      ),
    ).toStrictEqual(sorted([holder, sponsor]))
    expect(fixture.ledger.autofills.at(-1)?.signersCount).toBe(2)
  })

  it('has a budget that requires the signature signed for too', async () => {
    const fixture = await batchClient({
      signerCount: 3,
      // lsfSponsorshipRequireSignForReserve
      budget: { ...BUDGET, Flags: 0x00020000 },
    })
    const [, holder, sponsor] = fixture.addresses

    await sponsoredAuthorize(fixture, sponsor)

    const batch = fixture.ledger.lastBatch()
    expect(
      batch.RawTransactions[0].RawTransaction.SponsorSignature,
    ).toStrictEqual({ SigningPubKey: '' })
    expect(
      sorted(
        batch.BatchSigners?.map((entry) => entry.BatchSigner.Account) ?? [],
      ),
    ).toStrictEqual(sorted([holder, sponsor]))
  })

  it('adds no signer for a sponsor that submits the Batch', async () => {
    const fixture = await batchClient({ signerCount: 2 })
    const [submitter, holder] = fixture.addresses

    await sponsoredAuthorize(fixture, submitter)

    const batch = fixture.ledger.lastBatch()
    expect(batch.RawTransactions[0].RawTransaction).toMatchObject({
      Sponsor: submitter,
      SponsorSignature: { SigningPubKey: '' },
    })
    expect(
      batch.BatchSigners?.map((entry) => entry.BatchSigner.Account),
    ).toStrictEqual([holder])
  })

  it('refuses the fee, which the Batch submitter pays', async () => {
    const fixture = await batchClient({ signerCount: 3, budget: BUDGET })
    const [submitter, holder, sponsor] = fixture.addresses

    const error = await failureOf(
      fixture.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.authorize(
            { mptIssuanceId: MPT_ID },
            { from: holder, sponsor: { account: sponsor, fee: true } },
          ),
          op.xrp.transfer({ to: holder, amount: '1' }),
        ],
        { from: submitter },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/pays every fee/u)
    expect(fixture.ledger.submitted).toHaveLength(0)
  })

  it('refuses a sponsor on an operation that creates nothing', async () => {
    const fixture = await batchClient({ signerCount: 3, budget: BUDGET })
    const [submitter, holder, sponsor] = fixture.addresses

    const error = await failureOf(
      fixture.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.xrp.transfer(
            { to: holder, amount: '1' },
            { sponsor: { account: sponsor } },
          ),
          op.xrp.transfer({ to: holder, amount: '2' }),
        ],
        { from: submitter },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/creates no entry/u)
  })

  it('refuses a budget with no reserve allowance left', async () => {
    const fixture = await batchClient({
      signerCount: 3,
      budget: { ...BUDGET, RemainingOwnerCount: 0 },
    })
    const [, , sponsor] = fixture.addresses

    const error = await failureOf(sponsoredAuthorize(fixture, sponsor))

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/no reserve allowance left/u)
    expect(fixture.ledger.submitted).toHaveLength(0)
  })

  it('refuses a sponsor that must sign and is not one of the client’s accounts', async () => {
    const fixture = await batchClient({ signerCount: 2 })

    const error = await failureOf(
      sponsoredAuthorize(fixture, Wallet.generate().classicAddress),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(/must sign the Batch/u)
    expect(fixture.ledger.submitted).toHaveLength(0)
  })
})

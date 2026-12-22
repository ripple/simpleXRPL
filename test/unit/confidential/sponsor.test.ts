import { IntentValidationError } from '../../../src/index.js'

import {
  confidentialWorld,
  failureOf,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type {
  ConfidentialWorld,
  IssuanceState,
} from './confidential-fixture.js'

/** `SponsorFlags.spfSponsorFee`. */
const SPF_SPONSOR_FEE = 0x1

/** `SponsorFlags.spfSponsorReserve`. */
const SPF_SPONSOR_RESERVE = 0x2

const METADATA = {
  ticker: 'CONF',
  name: 'Confidential Test Token',
  icon: 'https://example.org/icon.png',
  asset_class: 'other',
  issuer_name: 'Example Co.',
} as const

/**
 * A world where alice has funds to spend and more waiting in her inbox, and
 * bob has funded a budget for her.
 *
 * @returns The world.
 */
async function sponsoredWorld(): Promise<ConfidentialWorld> {
  const world = await confidentialWorld()
  await setConfidentialBalance(world, world.alice, {
    spending: BigInt(1000),
    inbox: BigInt(500),
  })
  await setConfidentialBalance(world, world.bob, {
    spending: BigInt(0),
    inbox: BigInt(0),
  })
  world.ledger.budget = {
    LedgerEntryType: 'Sponsorship',
    Flags: 0,
    FeeAmount: '1000000',
    RemainingOwnerCount: 0,
  }
  return world
}

describe('a sponsor on a confidential operation', () => {
  it('pays the fee of a merge, and the result says so', async () => {
    const world = await sponsoredWorld()

    const result = await world.client.token.mergeInbox(
      { mptIssuanceId: world.mptIssuanceId },
      { from: world.alice, sponsor: { account: world.bob } },
    )

    const [merge] = world.ledger.submitted
    expect(merge).toMatchObject({
      TransactionType: 'ConfidentialMPTMergeInbox',
      Account: world.alice,
      Sponsor: world.bob,
      SponsorFlags: SPF_SPONSOR_FEE,
    })
    expect(merge.SponsorSignature).toBeUndefined()
    expect(result.sponsorship).toStrictEqual({
      sponsor: world.bob,
      feePaid: true,
      reserveCovered: false,
      source: 'pool',
    })
  })

  it('pays the fee of a transfer and of the merge it runs first', async () => {
    const world = await sponsoredWorld()

    await world.client.token.confidentialTransfer(
      { to: world.bob, amount: world.amount('1') },
      { from: world.alice, sponsor: { account: world.bob } },
    )

    expect(
      world.ledger.submitted.map((tx) => [tx.TransactionType, tx.Sponsor]),
    ).toStrictEqual([
      ['ConfidentialMPTMergeInbox', world.bob],
      ['ConfidentialMPTSend', world.bob],
    ])
  })

  it('refuses a sponsor that would pay for nothing', async () => {
    const world = await sponsoredWorld()

    const error = await failureOf(
      world.client.token.mergeInbox(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.alice, sponsor: { account: world.bob, fee: false } },
      ),
    )

    // A confidential transaction creates nothing, so a sponsor that pays
    // no fee has nothing to pay for.
    expect(error).toBeInstanceOf(IntentValidationError)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses a reserve, which a confidential transaction cannot have sponsored', async () => {
    const world = await sponsoredWorld()

    const error = await failureOf(
      world.client.token.mergeInbox(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.alice, sponsor: { account: world.bob, reserve: true } },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/cannot be sponsored/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('is refused on an operation queued in a Batch, where the submitter pays every fee', async () => {
    const world = await sponsoredWorld()

    const error = await failureOf(
      world.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.mergeInbox(
            { mptIssuanceId: world.mptIssuanceId },
            { sponsor: { account: world.bob } },
          ),
          op.xrp.transfer({ to: world.bob, amount: '1' }),
        ],
        { from: world.alice },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(
      /can only have its fee sponsored, and inside a Batch/u,
    )
    expect(world.ledger.submitted).toHaveLength(0)
  })
})

describe('a sponsor on the steps a confidential operation runs', () => {
  /** A budget that pays fees and holds reserves. */
  const BUDGET = {
    LedgerEntryType: 'Sponsorship',
    Flags: 0,
    FeeAmount: '1000000',
    RemainingOwnerCount: 5,
  }

  /**
   * The sponsor fields of each submitted transaction, in order.
   *
   * @param world - The world.
   * @returns `[type, Sponsor, SponsorFlags]` per transaction.
   */
  function sponsorsOf(world: ConfidentialWorld): unknown[] {
    return world.ledger.submitted.map((tx) => [
      tx.TransactionType,
      tx.Sponsor,
      tx.SponsorFlags,
    ])
  }

  it('sponsors the lock a clawback runs first', async () => {
    const world = await sponsoredWorld()

    await world.client.token.confidentialClawback(
      { mptIssuanceId: world.mptIssuanceId, holder: world.alice },
      { sponsor: { account: world.bob } },
    )

    expect(sponsorsOf(world)).toStrictEqual([
      ['MPTokenIssuanceSet', world.bob, SPF_SPONSOR_FEE],
      ['ConfidentialMPTClawback', world.bob, SPF_SPONSOR_FEE],
    ])
  })

  it('sponsors an issuance and the key registration after it', async () => {
    const world = await confidentialWorld()
    world.ledger.budget = BUDGET

    const result = await world.client.token.issue(
      { metadata: METADATA, allowConfidentialBalance: true },
      { sponsor: { account: world.bob } },
    )

    expect(sponsorsOf(world)).toStrictEqual([
      // Creating the issuance: fee and reserve.
      [
        'MPTokenIssuanceCreate',
        world.bob,
        SPF_SPONSOR_FEE + SPF_SPONSOR_RESERVE,
      ],
      // Registering its keys creates nothing: fee only.
      ['MPTokenIssuanceSet', world.bob, SPF_SPONSOR_FEE],
    ])
    expect(result.sponsorship?.reserveCovered).toBe(true)
  })

  it('leaves the key registration unsponsored when the sponsor pays no fee', async () => {
    const world = await confidentialWorld()
    world.ledger.budget = BUDGET

    await world.client.token.issue(
      { metadata: METADATA, allowConfidentialBalance: true },
      { sponsor: { account: world.bob, fee: false } },
    )

    expect(sponsorsOf(world)).toStrictEqual([
      ['MPTokenIssuanceCreate', world.bob, SPF_SPONSOR_RESERVE],
      ['MPTokenIssuanceSet', undefined, undefined],
    ])
  })

  it('sponsors the key registration of enableConfidential', async () => {
    const world = await confidentialWorld()
    world.ledger.budget = BUDGET
    delete (world.ledger.issuance as IssuanceState).IssuerEncryptionKey

    const result = await world.client.token.enableConfidential(
      { mptIssuanceId: world.mptIssuanceId },
      { sponsor: { account: world.bob } },
    )

    expect(sponsorsOf(world)).toStrictEqual([
      ['MPTokenIssuanceSet', world.bob, SPF_SPONSOR_FEE],
    ])
    expect(result.sponsorship?.source).toBe('pool')
  })
})

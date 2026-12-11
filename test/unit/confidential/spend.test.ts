import { loadMptCrypto } from 'xrpl'
import type { ConfidentialMPTConvertBack, ConfidentialMPTSend } from 'xrpl'

import {
  ConfidentialKeyError,
  IntentValidationError,
  MultiStepFailureError,
} from '../../../src/index.js'

import {
  ACCOUNT_SEQUENCE,
  applyMergesFor,
  confidentialWorld,
  failureOf,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type { ConfidentialWorld } from './confidential-fixture.js'

/**
 * A world where alice and bob both have confidential balances.
 *
 * @param alice - Alice's spendable and inbox amounts, in base units.
 * @param alice.spending - Her spendable balance.
 * @param alice.inbox - Her inbox.
 * @returns The world.
 */
async function worldWithBalances(alice: {
  spending: bigint
  inbox: bigint
}): Promise<ConfidentialWorld> {
  const world = await confidentialWorld()
  await setConfidentialBalance(world, world.alice, alice)
  await setConfidentialBalance(world, world.bob, {
    spending: BigInt(0),
    inbox: BigInt(0),
  })
  applyMergesFor(world, world.alice, alice)
  return world
}

describe('Token.confidentialTransfer', () => {
  it('sends from the spendable balance without a merge when the inbox is empty', async () => {
    const world = await worldWithBalances({
      spending: BigInt(1000),
      inbox: BigInt(0),
    })

    const result = await world.client.token.confidentialTransfer(
      { to: world.bob, amount: world.amount('2.5'), destinationTag: 9 },
      { from: world.alice },
    )

    expect(world.ledger.submitted).toHaveLength(1)
    const tx = world.ledger.submitted[0] as ConfidentialMPTSend
    expect(tx).toMatchObject({
      TransactionType: 'ConfidentialMPTSend',
      Account: world.alice,
      Destination: world.bob,
      DestinationTag: 9,
      MPTokenIssuanceID: world.mptIssuanceId,
      Sequence: ACCOUNT_SEQUENCE,
    })
    expect(tx.ZKProof).toEqual(expect.any(String))
    expect(result.intent).toEqual({
      mptIssuanceId: world.mptIssuanceId,
      to: world.bob,
      amount: '2.5',
      mergeTxHash: undefined,
    })
  })

  it('hides the amount: only the parties can decrypt it', async () => {
    const world = await worldWithBalances({
      spending: BigInt(1000),
      inbox: BigInt(0),
    })

    await world.client.token.confidentialTransfer(
      { to: world.bob, amount: world.amount('2.5') },
      { from: world.alice },
    )

    const tx = world.ledger.submitted[0] as ConfidentialMPTSend
    expect(JSON.stringify(tx)).not.toContain('"250"')
    const crypto = await loadMptCrypto()
    await expect(
      crypto.decryptAmountBounded(
        tx.DestinationEncryptedAmount,
        world.client.confidentialKeys.get(world.bob)?.privateKey as string,
        BigInt(1000),
      ),
    ).resolves.toBe(BigInt(250))
  })

  it('merges the inbox first, then proves against the merged balance', async () => {
    const world = await worldWithBalances({
      spending: BigInt(100),
      inbox: BigInt(400),
    })

    // 4.5 is more than the 1.00 spendable before the merge.
    const result = await world.client.token.confidentialTransfer(
      { to: world.bob, amount: world.amount('4.5') },
      { from: world.alice },
    )

    expect(world.ledger.submitted.map((tx) => tx.TransactionType)).toEqual([
      'ConfidentialMPTMergeInbox',
      'ConfidentialMPTSend',
    ])
    expect(result.intent.mergeTxHash).toBe('1'.padStart(64, '0'))
    expect(result.txHash).toBe('2'.padStart(64, '0'))
  })

  it('leaves the inbox alone when mergeFirst is false', async () => {
    const world = await worldWithBalances({
      spending: BigInt(1000),
      inbox: BigInt(400),
    })

    await world.client.token.confidentialTransfer(
      { to: world.bob, amount: world.amount('1'), mergeFirst: false },
      { from: world.alice },
    )

    expect(world.ledger.submitted.map((tx) => tx.TransactionType)).toEqual([
      'ConfidentialMPTSend',
    ])
  })

  it('reports an overspend before anything is submitted', async () => {
    const world = await worldWithBalances({
      spending: BigInt(100),
      inbox: BigInt(0),
    })

    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('5') },
        { from: world.alice },
      ),
    ).rejects.toThrow(IntentValidationError)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('carries the merge when the send fails after it', async () => {
    const world = await worldWithBalances({
      spending: BigInt(100),
      inbox: BigInt(400),
    })

    // More than the merged balance, so the proof cannot be built.
    const error = (await failureOf(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('9') },
        { from: world.alice },
      ),
    )) as MultiStepFailureError

    expect(error).toBeInstanceOf(MultiStepFailureError)
    expect(error.failed.step).toBe(1)
    expect(error.committed).toHaveLength(1)
    expect(error.committed[0].txHash).toBe('1'.padStart(64, '0'))
  })

  it('checks the destination can receive before merging', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(100),
      inbox: BigInt(400),
    })

    // Bob holds the token but has never converted.
    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(/has no confidential balance/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses the sender or the issuer as destination', async () => {
    const world = await worldWithBalances({
      spending: BigInt(100),
      inbox: BigInt(0),
    })

    for (const to of [world.alice, world.issuer]) {
      // eslint-disable-next-line no-await-in-loop -- one assertion per destination
      await expect(
        world.client.token.confidentialTransfer(
          { to, amount: world.amount('1') },
          { from: world.alice },
        ),
      ).rejects.toThrow(/sends to another holder/u)
    }
  })

  it('refuses a sender that has not converted yet', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(/Token\.convertToConfidential/u)
  })

  it('refuses a bound key that is not the one on the ledger', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(100),
      inbox: BigInt(0),
      publicKey: world.keys.bob.publicKey,
    })

    await expect(
      world.client.token.confidentialTransfer(
        { to: world.bob, amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(ConfidentialKeyError)
  })
})

describe('Token.convertToPublic', () => {
  it('reveals an amount back to the public balance', async () => {
    const world = await worldWithBalances({
      spending: BigInt(1000),
      inbox: BigInt(0),
    })

    const result = await world.client.token.convertToPublic(
      { amount: world.amount('4') },
      { from: world.alice },
    )

    const tx = world.ledger.submitted[0] as ConfidentialMPTConvertBack
    expect(tx).toMatchObject({
      TransactionType: 'ConfidentialMPTConvertBack',
      Account: world.alice,
      MPTokenIssuanceID: world.mptIssuanceId,
      MPTAmount: '400',
      Sequence: ACCOUNT_SEQUENCE,
    })
    expect(tx.ZKProof).toEqual(expect.any(String))
    expect(result.intent).toEqual({
      mptIssuanceId: world.mptIssuanceId,
      amount: '4',
      mergeTxHash: undefined,
    })
  })

  it('merges the inbox first when it holds funds', async () => {
    const world = await worldWithBalances({
      spending: BigInt(0),
      inbox: BigInt(400),
    })

    const result = await world.client.token.convertToPublic(
      { amount: world.amount('4') },
      { from: world.alice },
    )

    expect(world.ledger.submitted.map((tx) => tx.TransactionType)).toEqual([
      'ConfidentialMPTMergeInbox',
      'ConfidentialMPTConvertBack',
    ])
    expect(result.intent.mergeTxHash).toBe('1'.padStart(64, '0'))
  })

  it('refuses a zero amount before merging the inbox', async () => {
    const world = await worldWithBalances({
      spending: BigInt(1000),
      inbox: BigInt(400),
    })

    await expect(
      world.client.token.convertToPublic(
        { amount: world.amount('0') },
        { from: world.alice },
      ),
    ).rejects.toThrow(IntentValidationError)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses the issuer', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.convertToPublic({ amount: world.amount('1') }),
    ).rejects.toThrow(/cannot run as the token's issuer/u)
  })
})

import type { ConfidentialMPTClawback } from 'xrpl'

import {
  ConfidentialKeyError,
  IntentValidationError,
  MultiStepFailureError,
} from '../../../src/index.js'

import {
  ACCOUNT_SEQUENCE,
  CONFIDENTIAL_FLAG,
  confidentialWorld,
  failureOf,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type {
  ConfidentialWorld,
  IssuanceState,
} from './confidential-fixture.js'

/** `lsfMPTCanTransfer | lsfMPTCanClawback | confidential`, without canLock. */
const NO_LOCK_FLAGS = 0x0060 + CONFIDENTIAL_FLAG

/**
 * A world where alice holds 3.00 spendable and 2.00 in her inbox.
 *
 * @param locked - Whether alice is already locked.
 * @returns The world.
 */
async function worldWithHolder(locked = false): Promise<ConfidentialWorld> {
  const world = await confidentialWorld()
  await setConfidentialBalance(world, world.alice, {
    spending: BigInt(300),
    inbox: BigInt(200),
    locked,
  })
  return world
}

describe('Token.confidentialClawback', () => {
  it('locks the holder, then burns its whole confidential balance', async () => {
    const world = await worldWithHolder()

    const result = await world.client.token.confidentialClawback({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    expect(world.ledger.submitted).toHaveLength(2)
    expect(world.ledger.submitted[0]).toMatchObject({
      TransactionType: 'MPTokenIssuanceSet',
      Account: world.issuer,
      Holder: world.alice,
      // tfMPTLock
      Flags: 1,
    })
    const tx = world.ledger.submitted[1] as ConfidentialMPTClawback
    expect(tx).toMatchObject({
      TransactionType: 'ConfidentialMPTClawback',
      Account: world.issuer,
      Holder: world.alice,
      MPTokenIssuanceID: world.mptIssuanceId,
      // spendable + inbox, read from the issuer's mirror
      MPTAmount: '500',
      Sequence: ACCOUNT_SEQUENCE,
    })
    expect(tx.ZKProof).toEqual(expect.any(String))
    expect(result.intent).toEqual({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
      amount: '500',
      lockTxHash: '1'.padStart(64, '0'),
    })
    expect(result.txHash).toBe('2'.padStart(64, '0'))
  })

  it('does not lock a holder that is locked already', async () => {
    const world = await worldWithHolder(true)

    const result = await world.client.token.confidentialClawback({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    expect(world.ledger.submitted.map((tx) => tx.TransactionType)).toEqual([
      'ConfidentialMPTClawback',
    ])
    expect(result.intent.lockTxHash).toBeUndefined()
  })

  it('skips the lock when asked to', async () => {
    const world = await worldWithHolder()

    await world.client.token.confidentialClawback({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
      lockHolderFirst: false,
    })

    expect(world.ledger.submitted.map((tx) => tx.TransactionType)).toEqual([
      'ConfidentialMPTClawback',
    ])
  })

  it('defaults to no lock on a token that cannot be locked', async () => {
    const world = await worldWithHolder()
    ;(world.ledger.issuance as IssuanceState).Flags = NO_LOCK_FLAGS

    await world.client.token.confidentialClawback({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    expect(world.ledger.submitted.map((tx) => tx.TransactionType)).toEqual([
      'ConfidentialMPTClawback',
    ])
  })

  it('refuses an explicit lock on a token that cannot be locked', async () => {
    const world = await worldWithHolder()
    ;(world.ledger.issuance as IssuanceState).Flags = NO_LOCK_FLAGS

    await expect(
      world.client.token.confidentialClawback({
        mptIssuanceId: world.mptIssuanceId,
        holder: world.alice,
        lockHolderFirst: true,
      }),
    ).rejects.toThrow(/created without `canLock`/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('carries the lock when the clawback fails after it', async () => {
    const world = await worldWithHolder()
    world.ledger.onSubmit = (transaction): void => {
      if (transaction.TransactionType === 'ConfidentialMPTClawback') {
        throw new Error('ledger unreachable')
      }
    }

    const error = (await failureOf(
      world.client.token.confidentialClawback({
        mptIssuanceId: world.mptIssuanceId,
        holder: world.alice,
      }),
    )) as MultiStepFailureError

    expect(error).toBeInstanceOf(MultiStepFailureError)
    expect(error.failed.step).toBe(1)
    expect(error.committed[0].txHash).toBe('1'.padStart(64, '0'))
  })

  it('refuses a holder with nothing to claw back', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(0),
      inbox: BigInt(0),
    })

    await expect(
      world.client.token.confidentialClawback({
        mptIssuanceId: world.mptIssuanceId,
        holder: world.alice,
      }),
    ).rejects.toThrow(/to claw back/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses a holder that never converted', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.confidentialClawback({
        mptIssuanceId: world.mptIssuanceId,
        holder: world.alice,
      }),
    ).rejects.toThrow(/has no confidential balance/u)
  })

  it('runs only as the issuer', async () => {
    const world = await worldWithHolder()

    await expect(
      world.client.token.confidentialClawback(
        { mptIssuanceId: world.mptIssuanceId, holder: world.alice },
        { from: world.bob },
      ),
    ).rejects.toThrow(/runs as the token's issuer/u)
  })

  it('refuses a token created without clawback', async () => {
    const world = await worldWithHolder()
    // canLock | canTransfer | confidential
    ;(world.ledger.issuance as IssuanceState).Flags = 0x0022 + CONFIDENTIAL_FLAG

    await expect(
      world.client.token.confidentialClawback({
        mptIssuanceId: world.mptIssuanceId,
        holder: world.alice,
      }),
    ).rejects.toThrow(/created without `canClawback`/u)
  })

  it('refuses an issuer key that is not the one on the issuance', async () => {
    const world = await worldWithHolder()
    ;(world.ledger.issuance as IssuanceState).IssuerEncryptionKey =
      world.keys.bob.publicKey

    const attempt = world.client.token.confidentialClawback({
      mptIssuanceId: world.mptIssuanceId,
      holder: world.alice,
    })

    await expect(attempt).rejects.toThrow(ConfidentialKeyError)
    await expect(attempt).rejects.not.toThrow(IntentValidationError)
  })
})

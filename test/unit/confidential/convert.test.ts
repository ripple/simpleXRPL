import { loadMptCrypto } from 'xrpl'
import type {
  ConfidentialMPTConvert,
  ConfidentialMPTMergeInbox,
  Transaction,
} from 'xrpl'

import {
  ConfidentialKeyError,
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type {
  Account,
  Custodian,
  SubmissionResult,
} from '../../../src/index.js'

import {
  ACCOUNT_SEQUENCE,
  CAPABLE_FLAGS,
  confidentialWorld,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type { IssuanceState } from './confidential-fixture.js'

/**
 * A custodial signer, standing in for any backend that is not local or
 * external.
 *
 * @param address - The account it owns.
 * @returns The custodian.
 */
function custodialSigner(address: string): Custodian {
  const notImplemented = async (): Promise<never> => {
    throw new Error('not implemented')
  }
  const custodian: Custodian = {
    kind: 'palisade-custody',
    primary: { address },
    capabilities: () => ({ nativeOps: new Set(), allowRaw: true }),
    listAccounts: async (): Promise<Account[]> => [
      { address, custodianRef: 'ref', signer: custodian },
    ],
    sign: notImplemented,
    submitAndWait: async (): Promise<SubmissionResult> => notImplemented(),
    submitAsync: notImplemented,
  }
  return custodian
}

describe('Token.convertToConfidential', () => {
  it('registers the holder key on the first conversion', async () => {
    const world = await confidentialWorld()

    const result = await world.client.token.convertToConfidential(
      { amount: world.amount('6.5') },
      { from: world.alice },
    )

    expect(world.ledger.submitted).toHaveLength(1)
    const tx = world.ledger.submitted[0] as ConfidentialMPTConvert
    expect(tx).toMatchObject({
      TransactionType: 'ConfidentialMPTConvert',
      Account: world.alice,
      MPTokenIssuanceID: world.mptIssuanceId,
      // 6.5 at scale 2
      MPTAmount: '650',
      HolderEncryptionKey: world.keys.alice.publicKey,
      // The proof is bound to this sequence, so it is the one submitted.
      Sequence: ACCOUNT_SEQUENCE,
    })
    expect(tx.ZKProof).toEqual(expect.any(String))
    expect(tx.AuditorEncryptedAmount).toBeUndefined()
    expect(result.intent).toEqual({
      mptIssuanceId: world.mptIssuanceId,
      amount: '6.5',
      keyRegistered: true,
    })
    expect(result.txHash).toEqual(expect.any(String))
  })

  it('encrypts the amount to the holder and the issuer', async () => {
    const world = await confidentialWorld()

    await world.client.token.convertToConfidential(
      { amount: world.amount('3') },
      { from: world.alice },
    )

    const tx = world.ledger.submitted[0] as ConfidentialMPTConvert
    const crypto = await loadMptCrypto()
    const bound = BigInt(1000)
    await expect(
      crypto.decryptAmountBounded(
        tx.HolderEncryptedAmount,
        world.client.confidentialKeys.get(world.alice)?.privateKey as string,
        bound,
      ),
    ).resolves.toBe(BigInt(300))
    await expect(
      crypto.decryptAmountBounded(
        tx.IssuerEncryptedAmount,
        world.client.confidentialKeys.get(world.issuer)?.privateKey as string,
        bound,
      ),
    ).resolves.toBe(BigInt(300))
  })

  it('omits the key and its proof once the holder is registered', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(100),
      inbox: BigInt(0),
    })

    const result = await world.client.token.convertToConfidential(
      { amount: world.amount('1') },
      { from: world.alice },
    )

    const tx = world.ledger.submitted[0] as ConfidentialMPTConvert
    expect(tx.HolderEncryptionKey).toBeUndefined()
    expect(tx.ZKProof).toBeUndefined()
    expect(result.intent.keyRegistered).toBe(false)
  })

  it('converts zero to register a key without moving funds', async () => {
    const world = await confidentialWorld()

    await world.client.token.convertToConfidential(
      { amount: world.amount('0') },
      { from: world.bob },
    )

    expect(world.ledger.submitted[0]).toMatchObject({
      MPTAmount: '0',
      HolderEncryptionKey: world.keys.bob.publicKey,
    })
  })

  it('adds the auditor ciphertext when the issuance has an auditor', async () => {
    const auditor = await confidentialWorld()
    const world = await confidentialWorld({
      auditorEncryptionKey: auditor.keys.alice.publicKey,
    })

    await world.client.token.convertToConfidential(
      { amount: world.amount('1') },
      { from: world.alice },
    )

    const tx = world.ledger.submitted[0] as ConfidentialMPTConvert
    expect(tx.AuditorEncryptedAmount).toEqual(expect.any(String))
  })

  it('refuses the issuer, which cannot hold a confidential balance', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.convertToConfidential({ amount: world.amount('1') }),
    ).rejects.toThrow(/cannot run as the token's issuer/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('needs a confidential key bound to the account', async () => {
    const world = await confidentialWorld()
    const stranger = world.client.account.create()
    world.ledger.holdings.set(stranger.address, {
      MPTokenIssuanceID: world.mptIssuanceId,
      Flags: 0,
    })

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: stranger.address },
      ),
    ).rejects.toThrow(ConfidentialKeyError)
  })

  it('refuses a bound key that is not the one on the ledger', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(100),
      inbox: BigInt(0),
      publicKey: world.keys.bob.publicKey,
    })

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(/not the one registered on the ledger/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses an account that does not hold the token', async () => {
    const world = await confidentialWorld()
    world.ledger.holdings.delete(world.alice)

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(/Token\.authorize first/u)
  })

  it('refuses a token that does not allow confidential balances', async () => {
    const world = await confidentialWorld()
    ;(world.ledger.issuance as IssuanceState).Flags = CAPABLE_FLAGS

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(/does not allow confidential balances/u)
  })

  it('refuses a token whose issuer key is not registered yet', async () => {
    const world = await confidentialWorld()
    delete (world.ledger.issuance as IssuanceState).IssuerEncryptionKey

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(/no issuer encryption key yet/u)
  })

  it('refuses a token that does not exist', async () => {
    const world = await confidentialWorld()
    world.ledger.issuance = undefined

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: world.alice },
      ),
    ).rejects.toThrow(IntentValidationError)
  })

  it('refuses an amount that is not an MPT', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.convertToConfidential(
        { amount: { asset: { kind: 'xrp' }, value: '1' } },
        { from: world.alice },
      ),
    ).rejects.toThrow(/requires an MPT amount/u)
  })

  it('refuses an account whose signer cannot run confidential operations', async () => {
    const custodial = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'
    const world = await confidentialWorld({
      extraSigners: [custodialSigner(custodial)],
    })
    await world.client.account.createConfidentialKey({ account: custodial })

    await expect(
      world.client.token.convertToConfidential(
        { amount: world.amount('1') },
        { from: custodial },
      ),
    ).rejects.toThrow(SignerCapabilityError)
  })
})

describe('Token.mergeInbox', () => {
  it('submits a merge for a holder with a confidential balance', async () => {
    const world = await confidentialWorld()
    await setConfidentialBalance(world, world.alice, {
      spending: BigInt(0),
      inbox: BigInt(500),
    })

    const result = await world.client.token.mergeInbox(
      { mptIssuanceId: world.mptIssuanceId },
      { from: world.alice },
    )

    const tx = world.ledger.submitted[0] as ConfidentialMPTMergeInbox
    expect(tx).toMatchObject<Partial<Transaction>>({
      TransactionType: 'ConfidentialMPTMergeInbox',
      Account: world.alice,
    })
    expect(tx.MPTokenIssuanceID).toBe(world.mptIssuanceId)
    expect(result.intent).toEqual({ mptIssuanceId: world.mptIssuanceId })
  })

  it('needs no confidential key: a merge carries no proof', async () => {
    const world = await confidentialWorld()
    const holder = world.client.account.create()
    await setConfidentialBalance(world, holder.address, {
      spending: BigInt(0),
      inbox: BigInt(5),
      publicKey: world.keys.bob.publicKey,
    })

    await world.client.token.mergeInbox(
      { mptIssuanceId: world.mptIssuanceId },
      { from: holder.address },
    )

    expect(world.ledger.submitted).toHaveLength(1)
  })

  it('refuses a holder that has not converted yet', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.mergeInbox(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.alice },
      ),
    ).rejects.toThrow(/has no confidential balance/u)
  })

  it('refuses the issuer', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.mergeInbox({ mptIssuanceId: world.mptIssuanceId }),
    ).rejects.toThrow(/cannot run as the token's issuer/u)
  })
})

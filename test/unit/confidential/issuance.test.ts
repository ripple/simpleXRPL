import type { MPTokenIssuanceCreate, MPTokenIssuanceSet } from 'xrpl'

import {
  ConfidentialKeyError,
  IntentValidationError,
  MultiStepFailureError,
  SignerCapabilityError,
} from '../../../src/index.js'

import {
  CAPABLE_FLAGS,
  CONFIDENTIAL_FLAG,
  confidentialWorld,
  failureOf,
} from './confidential-fixture.js'
import type { IssuanceState } from './confidential-fixture.js'

const METADATA = {
  ticker: 'TBILL',
  name: 'Acme T-Bill Token',
  icon: 'https://acme.example/icon.png',
  asset_class: 'rwa',
  asset_subclass: 'treasury',
  issuer_name: 'Acme Inc',
} as const

/** `tfMPTSetCanHoldConfidentialBalance`. */
const TF_SET_CAN_HOLD_CONFIDENTIAL_BALANCE = 0x0100

describe('Token.issue with allowConfidentialBalance', () => {
  it('creates the issuance with the flag, then registers the issuer key', async () => {
    const world = await confidentialWorld()

    const result = await world.client.token.issue({
      metadata: METADATA,
      allowConfidentialBalance: true,
    })

    expect(world.ledger.submitted).toHaveLength(2)
    const create = world.ledger.submitted[0] as MPTokenIssuanceCreate
    expect(create.TransactionType).toBe('MPTokenIssuanceCreate')
    // The default capabilities plus tfMPTCanHoldConfidentialBalance.

    expect(create.Flags).toBe(CAPABLE_FLAGS | CONFIDENTIAL_FLAG)
    const set = world.ledger.submitted[1] as MPTokenIssuanceSet
    expect(set).toMatchObject({
      TransactionType: 'MPTokenIssuanceSet',
      Account: world.issuer,
      MPTokenIssuanceID: world.mptIssuanceId,
      // Defaults to the key bound to the issuer account.
      IssuerEncryptionKey: world.keys.issuer.publicKey,
    })
    // The flag is on already, so this Set only carries keys.
    expect(set.Flags ?? 0).toBe(0)
    expect(set.AuditorEncryptionKey).toBeUndefined()
    expect(result.intent).toEqual({
      mptIssuanceId: world.mptIssuanceId,
      confidentialKeysTxHash: '2'.padStart(64, '0'),
    })
    // The result itself is the creation.
    expect(result.txHash).toBe('1'.padStart(64, '0'))
  })

  it('registers the keys the caller passes, auditor included', async () => {
    const world = await confidentialWorld()

    await world.client.token.issue({
      metadata: METADATA,
      allowConfidentialBalance: true,
      issuerEncryptionKey: world.keys.alice.publicKey.toLowerCase(),
      auditorEncryptionKey: world.keys.bob.publicKey,
    })

    expect(world.ledger.submitted[1]).toMatchObject({
      IssuerEncryptionKey: world.keys.alice.publicKey,
      AuditorEncryptionKey: world.keys.bob.publicKey,
    })
  })

  it('leaves a plain issuance exactly as before', async () => {
    const world = await confidentialWorld()

    const result = await world.client.token.issue({ metadata: METADATA })

    expect(world.ledger.submitted).toHaveLength(1)
    expect((world.ledger.submitted[0] as MPTokenIssuanceCreate).Flags).toBe(
      CAPABLE_FLAGS,
    )
    expect(result.intent).toEqual({ mptIssuanceId: world.mptIssuanceId })
  })

  it('checks the keys before creating anything', async () => {
    const world = await confidentialWorld()
    const keyless = world.client.account.create()

    await expect(
      world.client.token.issue(
        { metadata: METADATA, allowConfidentialBalance: true },
        { from: keyless.address },
      ),
    ).rejects.toThrow(ConfidentialKeyError)
    await expect(
      world.client.token.issue({
        metadata: METADATA,
        allowConfidentialBalance: true,
        issuerEncryptionKey: 'ABCDEF',
      }),
    ).rejects.toThrow(/33-byte compressed public key/u)
    await expect(
      world.client.token.issue({
        metadata: METADATA,
        allowConfidentialBalance: true,
        auditorEncryptionKey: `04${'A'.repeat(64)}`,
      }),
    ).rejects.toThrow(/auditorEncryptionKey must be/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses a transfer fee together with confidential balances', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.issue({
        metadata: METADATA,
        allowConfidentialBalance: true,
        transferFee: 0.5,
      }),
    ).rejects.toThrow(/transfer fee and confidential balances/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses keys on a token without confidential balances', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.issue({
        metadata: METADATA,
        issuerEncryptionKey: world.keys.issuer.publicKey,
      }),
    ).rejects.toThrow(IntentValidationError)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it.each([{ dryRun: true }, { fee: { maxFeeDrops: '5000' } }])(
    'submits neither transaction when the signer refuses %j',
    async (options) => {
      const world = await confidentialWorld()

      const error = await failureOf(
        world.client.token.issue(
          { metadata: METADATA, allowConfidentialBalance: true },
          options,
        ),
      )

      // Refused on the create, so the key registration is never reached.
      expect(error).toBeInstanceOf(SignerCapabilityError)
      expect(world.ledger.submitted).toHaveLength(0)
    },
  )

  it('carries the created issuance when the key registration fails', async () => {
    const world = await confidentialWorld()
    world.ledger.onSubmit = (transaction): void => {
      if (transaction.TransactionType === 'MPTokenIssuanceSet') {
        throw new Error('ledger unreachable')
      }
    }

    const error = (await failureOf(
      world.client.token.issue({
        metadata: METADATA,
        allowConfidentialBalance: true,
      }),
    )) as MultiStepFailureError

    expect(error).toBeInstanceOf(MultiStepFailureError)
    expect(error.failed.step).toBe(1)
    expect(error.committed).toHaveLength(1)
    expect(error.committed[0].txHash).toBe('1'.padStart(64, '0'))
    // What `enableConfidential` needs to finish the job.
    expect(error.committed[0].intent).toEqual({
      mptIssuanceId: world.mptIssuanceId,
    })
  })
})

describe('Token.enableConfidential', () => {
  it('registers the keys alone on a token that already has the flag', async () => {
    const world = await confidentialWorld()
    delete (world.ledger.issuance as IssuanceState).IssuerEncryptionKey

    const result = await world.client.token.enableConfidential({
      mptIssuanceId: world.mptIssuanceId,
    })

    const set = world.ledger.submitted[0] as MPTokenIssuanceSet
    expect(set).toMatchObject({
      TransactionType: 'MPTokenIssuanceSet',
      MPTokenIssuanceID: world.mptIssuanceId,
      IssuerEncryptionKey: world.keys.issuer.publicKey,
    })
    expect(set.Flags ?? 0).toBe(0)
    expect(result.intent).toEqual({
      mptIssuanceId: world.mptIssuanceId,
      issuerEncryptionKey: world.keys.issuer.publicKey,
      auditorEncryptionKey: undefined,
    })
  })

  it('also turns confidential balances on for a token without the flag', async () => {
    const world = await confidentialWorld()
    const issuance = world.ledger.issuance as IssuanceState
    issuance.Flags = CAPABLE_FLAGS
    delete issuance.IssuerEncryptionKey

    await world.client.token.enableConfidential({
      mptIssuanceId: world.mptIssuanceId,
      auditorEncryptionKey: world.keys.bob.publicKey,
    })

    expect(world.ledger.submitted[0]).toMatchObject({
      Flags: TF_SET_CAN_HOLD_CONFIDENTIAL_BALANCE,
      IssuerEncryptionKey: world.keys.issuer.publicKey,
      AuditorEncryptionKey: world.keys.bob.publicKey,
    })
  })

  it('refuses to replace a registered issuer key', async () => {
    const world = await confidentialWorld()

    await expect(
      world.client.token.enableConfidential({
        mptIssuanceId: world.mptIssuanceId,
      }),
    ).rejects.toThrow(/cannot be replaced/u)
    expect(world.ledger.submitted).toHaveLength(0)
  })

  it('refuses a token that charges a transfer fee', async () => {
    const world = await confidentialWorld()
    const issuance = world.ledger.issuance as IssuanceState
    issuance.Flags = CAPABLE_FLAGS
    issuance.TransferFee = 100
    delete issuance.IssuerEncryptionKey

    await expect(
      world.client.token.enableConfidential({
        mptIssuanceId: world.mptIssuanceId,
      }),
    ).rejects.toThrow(/charges a transfer fee/u)
  })

  it('runs only as the issuer', async () => {
    const world = await confidentialWorld()
    delete (world.ledger.issuance as IssuanceState).IssuerEncryptionKey

    await expect(
      world.client.token.enableConfidential(
        { mptIssuanceId: world.mptIssuanceId },
        { from: world.alice },
      ),
    ).rejects.toThrow(/runs as the token's issuer/u)
  })

  it('needs an issuer key, passed or bound', async () => {
    const world = await confidentialWorld()
    const keyless = world.client.account.create()
    const issuance = world.ledger.issuance as IssuanceState
    issuance.Issuer = keyless.address
    delete issuance.IssuerEncryptionKey

    await expect(
      world.client.token.enableConfidential(
        { mptIssuanceId: world.mptIssuanceId },
        { from: keyless.address },
      ),
    ).rejects.toThrow(ConfidentialKeyError)
  })

  it('refuses a token that does not exist', async () => {
    const world = await confidentialWorld()
    world.ledger.issuance = undefined

    await expect(
      world.client.token.enableConfidential({
        mptIssuanceId: world.mptIssuanceId,
      }),
    ).rejects.toThrow(/was not found on the ledger/u)
  })
})

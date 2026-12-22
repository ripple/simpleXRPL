import { secp256k1 } from '@noble/curves/secp256k1'
import { Wallet } from 'xrpl'
import type { Batch } from 'xrpl'

import { assertSponsoredEntriesSupported } from '../../../src/custodians/ripple/mapping/sponsorship.js'
import { VersionGuard } from '../../../src/custodians/ripple/versioning/version-guard.js'
import {
  ExternalSigner,
  IntentValidationError,
  SignerCapabilityError,
  UnsupportedInVersionError,
} from '../../../src/index.js'
import type {
  Account,
  Custodian,
  EcdsaSignature,
  ExternalSignerPort,
} from '../../../src/index.js'

import { batchClient, failureOf, sorted } from './batch-fixture.js'
import type { BatchFixture } from './batch-fixture.js'

const MPT_ID = '0000000100000000000000000000000000000000000000AB'
const OTHER_MPT_ID = '0000000200000000000000000000000000000000000000CD'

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

describe('sponsors across a whole Batch', () => {
  it('refuses operations that together draw more reserves than the budget has', async () => {
    const fixture = await batchClient({
      signerCount: 3,
      budget: { ...BUDGET, RemainingOwnerCount: 1 },
    })
    const [submitter, holder, sponsor] = fixture.addresses

    const error = await failureOf(
      fixture.client.batch.submit(
        'allOrNothing',
        (op) => [
          op.token.authorize(
            { mptIssuanceId: MPT_ID },
            { from: holder, sponsor: { account: sponsor } },
          ),
          op.token.authorize(
            { mptIssuanceId: OTHER_MPT_ID },
            { from: holder, sponsor: { account: sponsor } },
          ),
        ],
        { from: submitter },
      ),
    )

    expect(error).toBeInstanceOf(IntentValidationError)
    expect((error as Error).message).toMatch(/draws 2 reserves .* has 1 left/u)
    expect(fixture.ledger.submitted).toHaveLength(0)
  })

  it.each(['onlyOne', 'untilFailure', 'independent'] as const)(
    'leaves a Batch that need not apply every operation to each one’s own check (%s)',
    async (mode) => {
      const fixture = await batchClient({
        signerCount: 3,
        budget: { ...BUDGET, RemainingOwnerCount: 1 },
      })
      const [submitter, holder, sponsor] = fixture.addresses

      await fixture.client.batch.submit(
        mode,
        (op) => [
          op.token.authorize(
            { mptIssuanceId: MPT_ID },
            { from: holder, sponsor: { account: sponsor } },
          ),
          op.token.authorize(
            { mptIssuanceId: OTHER_MPT_ID },
            { from: holder, sponsor: { account: sponsor } },
          ),
        ],
        { from: submitter },
      )

      expect(fixture.ledger.submitted).toHaveLength(1)
    },
  )

  it('takes operations the budget covers together', async () => {
    const fixture = await batchClient({
      signerCount: 3,
      budget: { ...BUDGET, RemainingOwnerCount: 2 },
    })
    const [submitter, holder, sponsor] = fixture.addresses

    await fixture.client.batch.submit(
      'allOrNothing',
      (op) => [
        op.token.authorize(
          { mptIssuanceId: MPT_ID },
          { from: holder, sponsor: { account: sponsor } },
        ),
        op.token.authorize(
          { mptIssuanceId: OTHER_MPT_ID },
          { from: holder, sponsor: { account: sponsor } },
        ),
      ],
      { from: submitter },
    )

    expect(fixture.ledger.submitted).toHaveLength(1)
  })

  it('has a sponsor on an external (KMS/HSM) signer sign the Batch', async () => {
    const external = await ExternalSigner.create({ signer: secp256k1Port() })
    const sponsor = external.primary.address
    const fixture = await batchClient({
      signerCount: 2,
      extraSigners: [external],
    })
    const [, holder] = fixture.addresses

    await sponsoredAuthorize(fixture, sponsor)

    const batch = fixture.ledger.lastBatch()
    expect(
      sorted(
        batch.BatchSigners?.map((entry) => entry.BatchSigner.Account) ?? [],
      ),
    ).toStrictEqual(sorted([holder, sponsor]))
  })

  it('refuses a sponsor whose signer cannot sign a Batch', async () => {
    const custodian = noBatchCustodian()
    const fixture = await batchClient({
      signerCount: 2,
      extraSigners: [custodian],
    })

    const error = await failureOf(
      sponsoredAuthorize(fixture, custodian.primary.address),
    )

    expect(error).toBeInstanceOf(SignerCapabilityError)
    expect((error as Error).message).toMatch(/cannot co-sign a Batch/u)
    expect(fixture.ledger.submitted).toHaveLength(0)
  })
})

describe('sponsored entries in a Ripple Custody Batch', () => {
  const batch = {
    TransactionType: 'Batch',
    Account: Wallet.generate().classicAddress,
    Flags: 0x00010000,
    RawTransactions: [
      {
        RawTransaction: {
          TransactionType: 'MPTokenAuthorize',
          Account: Wallet.generate().classicAddress,
          MPTokenIssuanceID: MPT_ID,
          Sponsor: Wallet.generate().classicAddress,
          SponsorFlags: SPF_SPONSOR_RESERVE,
        },
      },
    ],
  } as unknown as Batch

  it('are refused on a version without sponsorship', () => {
    expect(() => {
      assertSponsoredEntriesSupported(guardFor(false), batch)
    }).toThrow(UnsupportedInVersionError)
  })

  it('pass on a version with it', () => {
    expect(() => {
      assertSponsoredEntriesSupported(guardFor(true), batch)
    }).not.toThrow()
  })
})

/**
 * A version guard, with or without the sponsorship operations.
 *
 * @param sponsorship - Whether the version knows them.
 * @returns The guard.
 */
function guardFor(sponsorship: boolean): VersionGuard {
  return new VersionGuard({
    appVersion: '1.99.0',
    source: 'detected',
    endpoints: new Set(),
    xrplOperations: new Set(
      sponsorship ? ['Batch', 'SponsorshipSetAsSponsor'] : ['Batch'],
    ),
    intentTypes: new Set(['v0_CreateTransactionOrder']),
  })
}

/**
 * An external signer over a fresh in-process secp256k1 key.
 *
 * @returns The port.
 */
function secp256k1Port(): ExternalSignerPort {
  const privateKey = secp256k1.utils.randomPrivateKey()
  const publicKeyHex = Buffer.from(secp256k1.getPublicKey(privateKey, true))
    .toString('hex')
    .toUpperCase()
  return {
    algorithm: 'secp256k1',
    publicKey: async (): Promise<string> => publicKeyHex,
    async signDigest(digest: Uint8Array): Promise<EcdsaSignature> {
      const signature = secp256k1.sign(digest, privateKey)
      return { r: signature.r, s: signature.s }
    },
  }
}

/**
 * A custodian that holds one account and cannot co-sign a Batch.
 *
 * @returns The custodian.
 */
function noBatchCustodian(): Custodian {
  const address = Wallet.generate().classicAddress
  const unused = async (): Promise<never> => {
    throw new Error('not used')
  }
  const custodian: Custodian = {
    kind: 'palisade-custody',
    primary: { address },
    capabilities: () => ({ nativeOps: new Set(), allowRaw: true }),
    listAccounts: async (): Promise<Account[]> => [
      { address, signer: custodian },
    ],
    sign: unused,
    submitAndWait: unused,
    submitAsync: unused,
  }
  return custodian
}

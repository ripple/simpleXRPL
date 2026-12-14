import { secp256k1 } from '@noble/curves/secp256k1'
import { encodeForSigningSponsor } from 'ripple-binary-codec'
import { sign, verify } from 'ripple-keypairs'
import { ECDSA, SponsorshipSetFlags, Wallet } from 'xrpl'
import type { AccountSet, Payment, SponsorshipSet, Transaction } from 'xrpl'

import { txToNativeSubmit } from '../../../src/custodians/palisade/mapping/submit-operations.js'
import { buildTransactionOrderPayload } from '../../../src/custodians/ripple/mapping/envelope.js'
import {
  assertNativeOrderSupported,
  toSponsorshipParams,
} from '../../../src/custodians/ripple/mapping/sponsorship.js'
import { txToOperation } from '../../../src/custodians/ripple/mapping/xrpl-operations.js'
import { VersionGuard } from '../../../src/custodians/ripple/versioning/version-guard.js'
import {
  ExternalSigner,
  SignerCapabilityError,
  UnsupportedInVersionError,
  dispatch,
} from '../../../src/index.js'
import type { Account, Custodian } from '../../../src/index.js'

const ALICE = Wallet.generate().classicAddress
const BOB = Wallet.generate().classicAddress

const sponsoredAccountSet: AccountSet = {
  TransactionType: 'AccountSet',
  Account: ALICE,
  SetFlag: 8,
  Sponsor: BOB,
  SponsorFlags: 3,
}

/**
 * Version capabilities, with or without the sponsorship operations.
 *
 * @param sponsorship - Whether the version knows them.
 * @returns The guard.
 */
function guardFor(sponsorship: boolean): VersionGuard {
  const operations = ['AccountSet', 'Payment', 'TrustSet']
  if (sponsorship) {
    operations.push('SponsorshipSetAsSponsor', 'SponsorshipSetAsSponsee')
  }
  return new VersionGuard({
    appVersion: '1.99.0',
    source: 'detected',
    endpoints: new Set(),
    xrplOperations: new Set(operations),
    intentTypes: new Set(['v0_CreateTransactionOrder']),
  })
}

describe('Ripple Custody sponsorship mapping', () => {
  it('sends the sponsor fields as the order’s sponsorship parameter', () => {
    const { payload } = buildTransactionOrderPayload({
      accountId: 'acc-1',
      transaction: sponsoredAccountSet,
    })
    expect(payload.parameters).toMatchObject({
      sponsorship: {
        sponsor: { type: 'Address', address: BOB },
        flags: ['spfSponsorFee', 'spfSponsorReserve'],
      },
    })
  })

  it('refuses a sponsor signature: Custody authorizes from a budget only', () => {
    expect(() =>
      toSponsorshipParams({
        ...sponsoredAccountSet,
        SponsorSignature: { SigningPubKey: '00', TxnSignature: '00' },
      }),
    ).toThrow(SignerCapabilityError)
  })

  it('maps the sponsor’s budget writes, and the sponsee’s delete', () => {
    const create: SponsorshipSet = {
      TransactionType: 'SponsorshipSet',
      Account: BOB,
      Sponsee: ALICE,
      FeeAmountDelta: '1000000',
      MaxFee: '500',
      RemainingOwnerCountDelta: 2,
      Flags: SponsorshipSetFlags.tfSponsorshipSetRequireSignForFee,
    }
    expect(txToOperation(create)).toStrictEqual({
      type: 'SponsorshipSetAsSponsor',
      sponsee: { type: 'Address', address: ALICE },
      feeAmountDelta: '1000000',
      maxFee: '500',
      remainingOwnerCountDelta: 2,
      flags: ['tfRequireSignForFee'],
    })
    expect(
      txToOperation({
        TransactionType: 'SponsorshipSet',
        Account: BOB,
        Sponsee: ALICE,
        Flags: SponsorshipSetFlags.tfDeleteObject,
      }),
    ).toMatchObject({ flags: ['tfDeleteObject'] })
    expect(
      txToOperation({
        TransactionType: 'SponsorshipSet',
        Account: ALICE,
        CounterpartySponsor: BOB,
        Flags: SponsorshipSetFlags.tfDeleteObject,
      }),
    ).toStrictEqual({
      type: 'SponsorshipSetAsSponsee',
      sponsor: { type: 'Address', address: BOB },
    })
  })

  it('carries tfSponsorCreatedAccount on an XRP payment, and no other flag', () => {
    const payment: Payment = {
      TransactionType: 'Payment',
      Account: BOB,
      Destination: ALICE,
      Amount: '1',
      Flags: 0x00080000,
    }
    expect(txToOperation(payment)).toMatchObject({
      flags: ['tfSponsorCreatedAccount'],
    })
    expect(() =>
      txToOperation({ ...payment, Flags: 0x00080000 | 0x00020000 }),
    ).toThrow(SignerCapabilityError)
  })

  it('refuses sponsorship on a version without it, before anything is sent', () => {
    expect(() => {
      assertNativeOrderSupported(guardFor(true), sponsoredAccountSet)
    }).not.toThrow()
    expect(() => {
      assertNativeOrderSupported(guardFor(false), sponsoredAccountSet)
    }).toThrow(UnsupportedInVersionError)
    expect(() => {
      assertNativeOrderSupported(guardFor(false), {
        TransactionType: 'SponsorshipSet',
        Account: BOB,
        Sponsee: ALICE,
        FeeAmountDelta: '1',
      })
    }).toThrow(
      expect.objectContaining({ capability: 'SponsorshipSetAsSponsor' }),
    )
  })
})

describe('Palisade and sponsorship', () => {
  it('has no native operation for a sponsored write', () => {
    expect(() => txToNativeSubmit(sponsoredAccountSet)).toThrow(
      SignerCapabilityError,
    )
  })

  it('routes a sponsored write to raw signing, or refuses it', () => {
    const palisade = (allowRaw: boolean): Account => ({
      address: ALICE,
      signer: {
        kind: 'palisade-custody',
        capabilities: () => ({
          nativeOps: new Set<Transaction['TransactionType']>(['AccountSet']),
          allowRaw,
        }),
      } as unknown as Custodian,
    })
    expect(dispatch(palisade(true), 'AccountSet')).toBe('palisade-native')
    expect(dispatch(palisade(true), 'AccountSet', { sponsored: true })).toBe(
      'palisade-raw',
    )
    expect(() =>
      dispatch(palisade(false), 'AccountSet', { sponsored: true }),
    ).toThrow(/cannot sign a sponsored AccountSet/u)
  })
})

/**
 * A sponsored `AccountSet` for a sponsor to co-sign.
 *
 * @param sponsor - The sponsor's address.
 * @returns The transaction.
 */
function toCosign(sponsor: string): AccountSet {
  return {
    TransactionType: 'AccountSet',
    Account: ALICE,
    Sponsor: sponsor,
    SponsorFlags: 1,
    Sequence: 1,
    Fee: '12',
    SigningPubKey: '00',
    TxnSignature: '00',
  }
}

describe('ExternalSigner.signAsSponsor', () => {
  it('signs the transaction under the sponsor prefix (ed25519)', async () => {
    const key = Wallet.generate(ECDSA.ed25519)
    const external = await ExternalSigner.create({
      signer: {
        algorithm: 'ed25519',
        publicKey: async () => key.publicKey,
        signMessage: async (message: Uint8Array) =>
          Buffer.from(
            sign(Buffer.from(message).toString('hex'), key.privateKey),
            'hex',
          ),
      },
    })
    const [account] = await external.listAccounts()
    const tx = toCosign(account.address)
    const signature = await external.signAsSponsor({ transaction: tx, account })
    expect(signature.SigningPubKey).toBe(key.publicKey)
    expect(
      verify(
        encodeForSigningSponsor(tx),
        signature.TxnSignature as string,
        key.publicKey,
      ),
    ).toBe(true)
  })

  it('signs the transaction under the sponsor prefix (secp256k1)', async () => {
    const key = Wallet.generate(ECDSA.secp256k1)
    // XRPL prefixes a secp256k1 private key with `00`.
    const privateKey = Buffer.from(key.privateKey.slice(2), 'hex')
    const external = await ExternalSigner.create({
      signer: {
        algorithm: 'secp256k1',
        publicKey: async () => key.publicKey,
        async signDigest(digest: Uint8Array) {
          const { r, s } = secp256k1.sign(digest, privateKey)
          return { r, s }
        },
      },
    })
    const [account] = await external.listAccounts()
    const tx = toCosign(account.address)
    const signature = await external.signAsSponsor({ transaction: tx, account })
    expect(signature.SigningPubKey).toBe(key.publicKey)
    expect(
      verify(
        encodeForSigningSponsor(tx),
        signature.TxnSignature as string,
        key.publicKey,
      ),
    ).toBe(true)
  })
})

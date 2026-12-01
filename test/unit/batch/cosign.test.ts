import { ed25519 } from '@noble/curves/ed25519'
import { secp256k1 } from '@noble/curves/secp256k1'
import { BatchFlags, GlobalFlags, Wallet, signMultiBatch } from 'xrpl'
import type { Batch, BatchSigner } from 'xrpl'

import { ExternalSigner, LocalSigner } from '../../../src/index.js'
import type {
  Account,
  EcdsaSignature,
  ExternalSignerPort,
} from '../../../src/index.js'

// Fixed test keys (never used on-ledger). The "KMS/HSM" signs with them
// in-process; a real port would delegate to the provider.
const SECP_PRIVATE =
  'c9537c5a2f3f7e1d4b6a8c0e2f4d6b8a1c3e5f7091b3d5f7a9c1e3050709b0d0'
const ED_PRIVATE =
  '9d61b19deffebc3a6c1f6b2d7e5f8a0b1c2d3e4f5061728394a5b6c7d8e9f001'

const secpKey = Uint8Array.from(Buffer.from(SECP_PRIVATE, 'hex'))
const edKey = Uint8Array.from(Buffer.from(ED_PRIVATE, 'hex'))
const SECP_PUBLIC = Buffer.from(secp256k1.getPublicKey(secpKey, true))
  .toString('hex')
  .toUpperCase()
const ED_PUBLIC =
  `ED${Buffer.from(ed25519.getPublicKey(edKey)).toString('hex')}`.toUpperCase()

const secpPort: ExternalSignerPort = {
  algorithm: 'secp256k1',
  publicKey: async (): Promise<string> => SECP_PUBLIC,
  async signDigest(digest: Uint8Array): Promise<EcdsaSignature> {
    const signature = secp256k1.sign(digest, secpKey)
    return { r: signature.r, s: signature.s }
  },
}
const edPort: ExternalSignerPort = {
  algorithm: 'ed25519',
  publicKey: async (): Promise<string> => ED_PUBLIC,
  signMessage: async (message: Uint8Array): Promise<Uint8Array> =>
    ed25519.sign(message, edKey),
}

// The same keys as in-process wallets, to sign with the client library.
const secpWallet = new Wallet(SECP_PUBLIC, `00${SECP_PRIVATE.toUpperCase()}`)
const edWallet = new Wallet(ED_PUBLIC, `ED${ED_PRIVATE.toUpperCase()}`)

const outer = Wallet.generate().classicAddress

/**
 * An autofilled Batch submitted by `outer`, with one payment from each account.
 *
 * @param accounts - The inner-transaction accounts.
 * @param overrides - Outer fields to replace (e.g. a ticket instead of a sequence).
 * @returns The Batch.
 */
function batchFor(
  accounts: readonly string[],
  overrides: Partial<Batch> = {},
): Batch {
  return {
    TransactionType: 'Batch',
    Account: outer,
    Flags: BatchFlags.tfAllOrNothing,
    Sequence: 10,
    Fee: '60',
    RawTransactions: accounts.map((account, index) => ({
      RawTransaction: {
        TransactionType: 'Payment',
        Account: account,
        Destination: outer,
        Amount: '1000',
        Flags: GlobalFlags.tfInnerBatchTxn,
        Sequence: 50 + index,
        Fee: '0',
        SigningPubKey: '',
      },
    })),
    ...overrides,
  }
}

/**
 * What the client library's own co-signing produces for a wallet.
 *
 * @param wallet - The co-signer's wallet.
 * @param batch - The Batch to co-sign.
 * @returns The `BatchSigner` entry.
 */
function libraryCosignature(
  wallet: Wallet,
  batch: Batch,
): BatchSigner | undefined {
  const copy = structuredClone(batch)
  signMultiBatch(wallet, copy)
  return copy.BatchSigners?.[0]
}

describe('LocalSigner.signBatch', () => {
  it("returns the account's BatchSigner entry and leaves the Batch untouched", async () => {
    const wallet = Wallet.generate()
    const signer = LocalSigner.fromSeed(wallet.seed as string)
    const account: Account = { address: wallet.classicAddress, signer }
    const batch = batchFor([outer, wallet.classicAddress])
    const before = structuredClone(batch)

    const signature = await signer.signBatch({ batch, account })

    expect(signature).toEqual(libraryCosignature(wallet, batch))
    expect(signature.BatchSigner.Account).toBe(wallet.classicAddress)
    expect(signature.BatchSigner.SigningPubKey).toBe(wallet.publicKey)
    // The Batch is shared by every co-signer; signing must not write to it.
    expect(batch).toEqual(before)
  })

  it('refuses to sign for an account it does not hold', async () => {
    const signer = LocalSigner.fromSeed(Wallet.generate().seed as string)
    const stranger = Wallet.generate().classicAddress
    await expect(
      signer.signBatch({
        batch: batchFor([outer, stranger]),
        account: { address: stranger, signer },
      }),
    ).rejects.toThrow(stranger)
  })
})

describe('ExternalSigner.signBatch', () => {
  // The SDK assembles the co-signing payload itself for an external key (the
  // client library's helper needs the private key in-process). Both signature
  // schemes are deterministic, so the result must be byte-identical to what the
  // library produces for the same key: any drift in the payload shows up here.
  it.each([
    ['secp256k1', secpPort, secpWallet],
    ['ed25519', edPort, edWallet],
  ] as const)(
    'produces the same %s co-signature as the client library',
    async (_curve, port, wallet) => {
      const signer = await ExternalSigner.create({ signer: port })
      expect(signer.primary.address).toBe(wallet.classicAddress)
      const account: Account = { address: wallet.classicAddress, signer }
      const batch = batchFor([outer, wallet.classicAddress, outer])

      const signature = await signer.signBatch({ batch, account })

      expect(signature).toEqual(libraryCosignature(wallet, batch))
    },
  )

  it('binds a ticketed Batch by its ticket sequence', async () => {
    const signer = await ExternalSigner.create({ signer: secpPort })
    const account: Account = { address: secpWallet.classicAddress, signer }
    const ticketed = batchFor([outer, secpWallet.classicAddress], {
      Sequence: 0,
      TicketSequence: 321,
    })

    const signature = await signer.signBatch({ batch: ticketed, account })

    expect(signature).toEqual(libraryCosignature(secpWallet, ticketed))
    // A different ticket is a different Batch, so a different signature.
    const other = batchFor([outer, secpWallet.classicAddress], {
      Sequence: 0,
      TicketSequence: 322,
    })
    const otherSignature = await signer.signBatch({ batch: other, account })
    expect(otherSignature.BatchSigner.TxnSignature).not.toBe(
      signature.BatchSigner.TxnSignature,
    )
  })

  it('signs under the account it acts for when the key is a regular key', async () => {
    const holder = Wallet.generate().classicAddress
    const signer = await ExternalSigner.create({
      signer: secpPort,
      address: holder,
    })
    const signature = await signer.signBatch({
      batch: batchFor([outer, holder]),
      account: { address: holder, signer },
    })
    expect(signature.BatchSigner.Account).toBe(holder)
    expect(signature.BatchSigner.SigningPubKey).toBe(SECP_PUBLIC)
  })
})

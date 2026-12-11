import { inspect } from 'node:util'

import { Wallet, deriveConfidentialKeypair } from 'xrpl'

import {
  ConfidentialKeyError,
  ConfidentialKeyStore,
  LocalSigner,
  SimpleXRPL,
} from '../../../src/index.js'
import type { LedgerPort, SimpleXRPLClient } from '../../../src/index.js'

const ALICE = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'
const BOB = 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn'

/** A confidential key seed (a secp256k1 family seed). */
const SEED = 'snoPBrXtMeMyMHUVTgbuqAfg1SUTb'
const OTHER_SEED = 'sn3nxiW7v8KXzPzAqzyHXbSSKNuN9'

const OFFLINE_LEDGER = {} as LedgerPort

/**
 * A client with one local signer, over a ledger that is never reached.
 *
 * @param confidentialKeys - Confidential key seeds to pass at init.
 * @returns The client.
 */
async function clientWith(
  confidentialKeys?: Readonly<Record<string, string>>,
): Promise<SimpleXRPLClient> {
  return SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    signers: [LocalSigner.fromSeed(Wallet.generate().seed as string)],
    ledger: OFFLINE_LEDGER,
    confidentialKeys,
  })
}

describe('ConfidentialKeyStore', () => {
  it('binds a seed and exposes the keypair it derives', () => {
    const store = new ConfidentialKeyStore()

    const publicKey = store.bind(ALICE, SEED)

    expect(publicKey).toBe(deriveConfidentialKeypair(SEED).publicKey)
    expect(store.get(ALICE)).toEqual(deriveConfidentialKeypair(SEED))
    expect(store.publicKey(ALICE)).toBe(publicKey)
    expect(store.get(BOB)).toBeUndefined()
    expect(store.publicKey(BOB)).toBeUndefined()
  })

  it('finds a keypair by public key, whatever the case', () => {
    const store = ConfidentialKeyStore.fromSeeds({ [ALICE]: SEED })
    const { publicKey } = deriveConfidentialKeypair(SEED)

    expect(store.findByPublicKey(publicKey.toLowerCase())).toEqual(
      deriveConfidentialKeypair(SEED),
    )
    expect(
      store.findByPublicKey(deriveConfidentialKeypair(OTHER_SEED).publicKey),
    ).toBeUndefined()
    expect(store.findByPublicKey(undefined)).toBeUndefined()
  })

  it('accepts the same seed again and refuses a different one', () => {
    const store = ConfidentialKeyStore.fromSeeds({ [ALICE]: SEED })

    expect(() => store.bind(ALICE, SEED)).not.toThrow()
    expect(() => store.bind(ALICE, OTHER_SEED)).toThrow(ConfidentialKeyError)
    expect(store.publicKey(ALICE)).toBe(
      deriveConfidentialKeypair(SEED).publicKey,
    )
  })

  it('rejects an invalid address or seed', () => {
    const store = new ConfidentialKeyStore()

    expect(() => store.bind('not-an-address', SEED)).toThrow(
      /not a valid r-address/u,
    )
    expect(() => store.bind(ALICE, 'not-a-seed')).toThrow(/not a valid seed/u)
    expect(() => ConfidentialKeyStore.fromSeeds({ [ALICE]: '' })).toThrow(
      ConfidentialKeyError,
    )
  })

  it('does not echo a seed passed where the address goes', () => {
    const store = new ConfidentialKeyStore()

    expect(() => store.bind(SEED, ALICE)).toThrow(ConfidentialKeyError)
    expect(() => store.bind(SEED, ALICE)).not.toThrow(new RegExp(SEED, 'u'))
    expect(() => ConfidentialKeyStore.fromSeeds({ [SEED]: ALICE })).not.toThrow(
      new RegExp(SEED, 'u'),
    )
  })

  it('never prints key material when inspected', () => {
    const store = ConfidentialKeyStore.fromSeeds({ [ALICE]: SEED })
    const { privateKey, publicKey } = deriveConfidentialKeypair(SEED)

    const printed = inspect(store, { depth: 5, showHidden: true })

    expect(printed).not.toContain(privateKey)
    expect(printed).not.toContain(publicKey)
    expect(JSON.stringify(store)).toBe('{}')
  })
})

describe('confidential keys on the client', () => {
  it('binds the keys passed at init', async () => {
    const client = await clientWith({ [ALICE]: SEED })

    expect(client.confidentialKeys.publicKey(ALICE)).toBe(
      deriveConfidentialKeypair(SEED).publicKey,
    )
  })

  it('rejects an invalid key at init', async () => {
    await expect(clientWith({ [ALICE]: 'nope' })).rejects.toThrow(
      ConfidentialKeyError,
    )
  })

  it('creates a key for the primary account and binds it', async () => {
    const client = await clientWith()
    const primary = client.primaryAddress() as string

    const created = await client.account.createConfidentialKey()

    expect(created.account).toBe(primary)
    expect(created.publicKey).toMatch(/^0[23][0-9A-F]{64}$/u)
    // The seed is all that is needed to get the same key back.
    expect(deriveConfidentialKeypair(created.seed as string).publicKey).toBe(
      created.publicKey,
    )
    expect(client.confidentialKeys.publicKey(primary)).toBe(created.publicKey)
  })

  it('creates a different key on every call', async () => {
    const client = await clientWith()

    const first = await client.account.createConfidentialKey({
      account: ALICE,
    })
    const second = await client.account.createConfidentialKey({
      account: BOB,
    })

    expect(first.seed).not.toBe(second.seed)
    expect(first.publicKey).not.toBe(second.publicKey)
  })

  it('does not replace the key an account already has', async () => {
    const client = await clientWith({ [ALICE]: SEED })

    await expect(
      client.account.createConfidentialKey({ account: ALICE }),
    ).rejects.toThrow(/already has a confidential key bound/u)
    expect(client.confidentialKeys.publicKey(ALICE)).toBe(
      deriveConfidentialKeypair(SEED).publicKey,
    )
  })

  it('binds an existing key from its seed', async () => {
    const client = await clientWith()

    const bound = client.account.bindConfidentialKey({
      account: ALICE,
      seed: SEED,
    })

    expect(bound).toEqual({
      account: ALICE,
      publicKey: deriveConfidentialKeypair(SEED).publicKey,
    })
    expect(() =>
      client.account.bindConfidentialKey({ account: ALICE, seed: OTHER_SEED }),
    ).toThrow(ConfidentialKeyError)
  })

  it('does not print bound keys when the client is inspected', async () => {
    const client = await clientWith({ [ALICE]: SEED })

    expect(inspect(client, { depth: 6 })).not.toContain(
      deriveConfidentialKeypair(SEED).privateKey,
    )
  })
})

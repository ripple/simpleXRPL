import { deriveConfidentialKeypair, isValidClassicAddress, Wallet } from 'xrpl'
import type { ConfidentialKeypair, ECDSA } from 'xrpl'

import { ConfidentialKeyError } from '../errors.js'

/**
 * A confidential key as created by `Account.createConfidentialKey`. Nothing
 * is written to the ledger. For a key this client holds, `seed` is the only
 * thing that can decrypt the balances encrypted under `publicKey` and must be
 * stored securely.
 */
export interface ConfidentialKeyCredentials {
  /** The account the key belongs to. */
  readonly account: string
  /** The 33-byte compressed public key (hex), as registered on the ledger. */
  readonly publicKey: string
  /**
   * The seed the key derives from (secret) — sensitive. Absent when the
   * account's signer holds the key, as Ripple Custody does: the signer never
   * hands the secret out, so there is nothing to store.
   */
  readonly seed?: string
}

/**
 * The curve confidential keys are on. Named by value: the `xrpl` enum is not
 * importable as a value from the ESM build.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the enum member's own value
const SECP256K1 = 'ecdsa-secp256k1' as ECDSA

/** A 33-byte compressed secp256k1 point as hex: `02`/`03` then 32 bytes. */
const PUBLIC_KEY_PATTERN = /^0[23][0-9A-F]{64}$/u

/**
 * Normalize a confidential public key to the uppercase hex the ledger stores,
 * rejecting anything that is not a 33-byte compressed point.
 *
 * @param key - The public key (hex).
 * @param label - What the key is, for the error message.
 * @returns The key in uppercase hex.
 * @throws {@link ConfidentialKeyError} if the key is malformed.
 */
export function normalizeConfidentialPublicKey(
  key: string,
  label: string,
): string {
  const upper = key.toUpperCase()
  if (!PUBLIC_KEY_PATTERN.test(upper)) {
    throw new ConfidentialKeyError(
      `${label} must be a 33-byte compressed public key in hex ` +
        '(66 characters starting with 02 or 03).',
    )
  }
  return upper
}

/**
 * Generate a seed for a new confidential key. The seed is a dedicated one:
 * it is never an account's signing seed.
 *
 * @returns A fresh seed.
 * @throws {@link ConfidentialKeyError} if key generation yields no seed.
 */
export function generateConfidentialSeed(): string {
  const { seed } = Wallet.generate(SECP256K1)
  if (seed === undefined) {
    throw new ConfidentialKeyError('Key generation did not return a seed')
  }
  return seed
}

/**
 * Derive the confidential keypair for a seed.
 *
 * @param seed - The seed (secret).
 * @returns The keypair.
 * @throws {@link ConfidentialKeyError} if the seed is not a valid seed.
 */
function keypairFromSeed(seed: string): ConfidentialKeypair {
  try {
    return deriveConfidentialKeypair(seed)
  } catch (error) {
    throw new ConfidentialKeyError(
      'The confidential key seed is not a valid seed.',
      { cause: error },
    )
  }
}

/**
 * The confidential keys a client holds, by account. A confidential key is
 * separate from an account's signing key: it encrypts and decrypts the
 * account's confidential balances and builds their proofs, in this process,
 * for an account signed locally or by an external (KMS/HSM) signer. A signer
 * that holds confidential keys itself, as Ripple Custody does, keeps them out
 * of this store.
 */
export class ConfidentialKeyStore {
  /**
   * Keypairs by r-address. A real JS private field, so logging or inspecting
   * the store (or the client holding it) never prints key material.
   */
  readonly #keys = new Map<string, ConfidentialKeypair>()

  /**
   * Build a store from an account-to-seed map.
   *
   * @param seeds - Confidential key seeds by r-address.
   * @returns The store.
   * @throws {@link ConfidentialKeyError} if an address or seed is invalid.
   */
  public static fromSeeds(
    seeds: Readonly<Record<string, string>> = {},
  ): ConfidentialKeyStore {
    const store = new ConfidentialKeyStore()
    for (const [address, seed] of Object.entries(seeds)) {
      store.bind(address, seed)
    }
    return store
  }

  /**
   * Bind a confidential key to an account, replacing nothing: an account
   * keeps the key it has.
   *
   * @param address - The account's r-address.
   * @param seed - The confidential key's seed.
   * @returns The public key now bound to the account.
   * @throws {@link ConfidentialKeyError} if the address or seed is invalid, or
   *   the account already has a different key bound.
   */
  public bind(address: string, seed: string): string {
    if (!isValidClassicAddress(address)) {
      // The value is left out: when the two arguments are swapped it is the seed.
      throw new ConfidentialKeyError(
        'Cannot bind a confidential key: the account is not a valid ' +
          'r-address. Pass the address first and the seed second.',
      )
    }
    const keypair = keypairFromSeed(seed)
    const bound = this.#keys.get(address)
    if (bound !== undefined && bound.publicKey !== keypair.publicKey) {
      throw new ConfidentialKeyError(
        `Account ${address} already has a different confidential key bound. ` +
          'A key registered on the ledger cannot be replaced, so the SDK ' +
          'does not swap a bound key.',
      )
    }
    this.#keys.set(address, keypair)
    return keypair.publicKey
  }

  /**
   * The keypair bound to an account.
   *
   * @param address - The account's r-address.
   * @returns The keypair, or `undefined` if none is bound.
   */
  public get(address: string): ConfidentialKeypair | undefined {
    return this.#keys.get(address)
  }

  /**
   * The public key bound to an account.
   *
   * @param address - The account's r-address.
   * @returns The public key (hex), or `undefined` if none is bound.
   */
  public publicKey(address: string): string | undefined {
    return this.#keys.get(address)?.publicKey
  }

  /**
   * Find a bound keypair by its public key, whichever account it is bound to.
   *
   * @param publicKey - The public key (hex) to look for, if any.
   * @returns The matching keypair, or `undefined`.
   */
  public findByPublicKey(
    publicKey: string | undefined,
  ): ConfidentialKeypair | undefined {
    if (publicKey === undefined) {
      return undefined
    }
    const wanted = publicKey.toUpperCase()
    for (const keypair of this.#keys.values()) {
      if (keypair.publicKey.toUpperCase() === wanted) {
        return keypair
      }
    }
    return undefined
  }
}

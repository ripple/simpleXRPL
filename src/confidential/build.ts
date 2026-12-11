import {
  ConnectionError,
  loadMptCrypto,
  prepareConfidentialClawback,
  prepareConfidentialConvert,
  prepareConfidentialConvertBack,
  prepareConfidentialSend,
} from 'xrpl'
import type {
  ConfidentialClawbackParams,
  ConfidentialConvertBackParams,
  ConfidentialConvertParams,
  ConfidentialMPTClawback,
  ConfidentialMPTConvert,
  ConfidentialMPTConvertBack,
  ConfidentialMPTSend,
  ConfidentialSendParams,
} from 'xrpl'

import { IntentValidationError, SimpleXRPLError } from '../errors.js'
import type { LedgerPort } from '../ports/index.js'

import { builderClient } from './ledger-state.js'

/**
 * Whether a failure while building is one to pass on as it is: an SDK error,
 * which already says what is wrong, or trouble with the ledger connection,
 * which says nothing about the operation and is the caller's to retry.
 *
 * @param error - What the builder threw.
 * @returns `true` if the error should not be re-wrapped.
 */
export function isNotABuildFailure(error: unknown): boolean {
  return error instanceof SimpleXRPLError || error instanceof ConnectionError
}

/**
 * Run a confidential transaction builder, reporting a failure as one error
 * class. The builders read the ledger, decrypt the balance and generate the
 * proof, and any of the three can fail: a balance too small for the amount
 * surfaces here as a proof that cannot be generated.
 *
 * @param transactionType - The transaction being built, for the error message.
 * @param run - The builder call.
 * @returns The unsigned transaction, with its `Sequence` set.
 * @throws {@link IntentValidationError} if the transaction cannot be built.
 *   A lost or timed-out ledger connection is thrown as it is.
 */
async function build<T>(
  transactionType: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isNotABuildFailure(error)) {
      throw error
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new IntentValidationError(
      `Could not build the ${transactionType}: ${reason}. The usual causes ` +
        'are a confidential balance smaller than the amount, or a ' +
        'confidential key that does not match the one on the ledger.',
      { cause: error },
    )
  }
}

/**
 * Build a `ConfidentialMPTConvert`. The holder's key is registered by the
 * transaction when the ledger has none yet.
 *
 * Each builder below returns its transaction with `Sequence` already set: the
 * proof is bound to it, so the transaction must be submitted as built.
 *
 * @param ledger - The ledger connection to read state through.
 * @param params - The conversion inputs.
 * @returns The unsigned transaction.
 */
export async function buildConvert(
  ledger: LedgerPort,
  params: ConfidentialConvertParams,
): Promise<ConfidentialMPTConvert> {
  return build('ConfidentialMPTConvert', async () =>
    prepareConfidentialConvert(builderClient(ledger), params),
  )
}

/**
 * Build a `ConfidentialMPTSend`.
 *
 * @param ledger - The ledger connection to read state through.
 * @param params - The send inputs.
 * @returns The unsigned transaction.
 */
export async function buildSend(
  ledger: LedgerPort,
  params: ConfidentialSendParams,
): Promise<ConfidentialMPTSend> {
  return build('ConfidentialMPTSend', async () =>
    prepareConfidentialSend(builderClient(ledger), params),
  )
}

/**
 * Build a `ConfidentialMPTConvertBack`.
 *
 * @param ledger - The ledger connection to read state through.
 * @param params - The convert-back inputs.
 * @returns The unsigned transaction.
 */
export async function buildConvertBack(
  ledger: LedgerPort,
  params: ConfidentialConvertBackParams,
): Promise<ConfidentialMPTConvertBack> {
  return build('ConfidentialMPTConvertBack', async () =>
    prepareConfidentialConvertBack(builderClient(ledger), params),
  )
}

/**
 * Build a `ConfidentialMPTClawback` for a holder's whole confidential
 * balance, which the builder decrypts with the issuer's key.
 *
 * @param ledger - The ledger connection to read state through.
 * @param params - The clawback inputs.
 * @returns The unsigned transaction.
 */
export async function buildClawback(
  ledger: LedgerPort,
  params: ConfidentialClawbackParams,
): Promise<ConfidentialMPTClawback> {
  return build('ConfidentialMPTClawback', async () =>
    prepareConfidentialClawback(builderClient(ledger), params),
  )
}

/**
 * Whether a ciphertext encrypts zero. Decryption only finds amounts up to a
 * bound, so a bound of zero answers this one question without a search. It
 * is quickest on a ciphertext that does encrypt zero; any other takes up to
 * about a second.
 *
 * @param ciphertext - The ciphertext, or `undefined` when the field is unset.
 * @param privateKey - The private key the ciphertext is encrypted under.
 * @returns `true` if the ciphertext is unset or encrypts zero.
 */
export async function encryptsZero(
  ciphertext: string | undefined,
  privateKey: string,
): Promise<boolean> {
  if (ciphertext === undefined) {
    return true
  }
  const crypto = await loadMptCrypto()
  try {
    await crypto.decryptAmountBounded(ciphertext, privateKey, BigInt(0))
    return true
  } catch {
    return false
  }
}

/**
 * Decrypt a ciphertext to its amount.
 *
 * The search needs a lookup table, built on first use and kept for the life
 * of the process. A `bound` below 2^24 uses a table that builds in a fraction
 * of a second; a larger one uses a table that takes tens of seconds to build.
 * Both the build and the search block the thread they run on.
 *
 * @param ciphertext - The ciphertext.
 * @param privateKey - The private key the ciphertext is encrypted under.
 * @param bound - The largest amount the ciphertext can hold.
 * @returns The amount, in base units.
 * @throws {@link IntentValidationError} if the ciphertext cannot be decrypted.
 */
export async function decryptAmount(
  ciphertext: string,
  privateKey: string,
  bound: bigint,
): Promise<bigint> {
  const crypto = await loadMptCrypto()
  try {
    return await crypto.decryptAmountBounded(ciphertext, privateKey, bound)
  } catch (error) {
    throw new IntentValidationError(
      'Could not decrypt the confidential balance with the bound key.',
      { cause: error },
    )
  }
}

import { decryptAmount, encryptsZero } from '../confidential/build.js'
import { signerHeldAccount } from '../confidential/guards.js'
import type { ConfidentialKeyStore } from '../confidential/keys.js'
import {
  readHolding,
  readIssuance,
  validatedLedgerIndex,
} from '../confidential/ledger-state.js'
import type { HoldingNode, IssuanceNode } from '../confidential/ledger-state.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { readAccountAddress } from '../reads/read-helpers.js'

import type {
  ConfidentialBalanceCiphertexts,
  TokenConfidentialBalanceData,
  TokenConfidentialBalanceParams,
  TokenConfidentialBalanceResult,
} from './token.confidential.types.js'

/** The amounts one key can see of a holding's confidential balance. */
type DecryptedView = Pick<
  TokenConfidentialBalanceData,
  'spending' | 'inbox' | 'total' | 'decryptedAs'
>

/**
 * The ciphertexts a holding stores, under the names this SDK uses.
 *
 * @param holding - The holder's `MPToken`.
 * @returns The ciphertexts.
 */
function rawCiphertexts(holding: HoldingNode): ConfidentialBalanceCiphertexts {
  return {
    spending: holding.ConfidentialBalanceSpending,
    inbox: holding.ConfidentialBalanceInbox,
    issuerEncryptedBalance: holding.IssuerEncryptedBalance,
    auditorEncryptedBalance: holding.AuditorEncryptedBalance,
  }
}

/**
 * Decrypt one ciphertext, skipping the search when it is unset or zero.
 *
 * @param ciphertext - The ciphertext, or `undefined` when the field is unset.
 * @param privateKey - The private key it is encrypted under.
 * @param bound - The largest amount it can hold.
 * @returns The amount, in base units.
 */
async function amountOf(
  ciphertext: string | undefined,
  privateKey: string,
  bound: bigint,
): Promise<bigint> {
  if (
    ciphertext === undefined ||
    (await encryptsZero(ciphertext, privateKey))
  ) {
    return BigInt(0)
  }
  return decryptAmount(ciphertext, privateKey, bound)
}

/**
 * Decrypt as much of a holding's confidential balance as the bound keys
 * allow. The holder's key reads the spendable balance and the inbox; the
 * issuer's and the auditor's each read only their mirror of the total.
 *
 * @param keys - The confidential keys bound on this client.
 * @param issuance - The token's issuance.
 * @param holding - The holder's `MPToken`.
 * @returns The amounts that could be read; empty when no key matches.
 */
async function decryptView(
  keys: ConfidentialKeyStore | undefined,
  issuance: IssuanceNode,
  holding: HoldingNode,
): Promise<DecryptedView> {
  // No balance can exceed the total held confidentially across all holders.
  const bound = BigInt(issuance.ConfidentialOutstandingAmount ?? '0')
  const holderKey = keys?.findByPublicKey(holding.HolderEncryptionKey)
  if (holderKey !== undefined) {
    const { privateKey } = holderKey
    const spending = await amountOf(
      holding.ConfidentialBalanceSpending,
      privateKey,
      bound,
    )
    const inbox = await amountOf(
      holding.ConfidentialBalanceInbox,
      privateKey,
      bound,
    )
    return {
      spending: spending.toString(),
      inbox: inbox.toString(),
      total: (spending + inbox).toString(),
      decryptedAs: 'holder',
    }
  }
  const mirrors = [
    ['issuer', issuance.IssuerEncryptionKey, holding.IssuerEncryptedBalance],
    ['auditor', issuance.AuditorEncryptionKey, holding.AuditorEncryptedBalance],
  ] as const
  for (const [viewer, publicKey, mirror] of mirrors) {
    const keypair = keys?.findByPublicKey(publicKey)
    if (keypair !== undefined && mirror !== undefined) {
      // eslint-disable-next-line no-await-in-loop -- at most one mirror is decrypted: the first whose key is bound.
      const total = await amountOf(mirror, keypair.privateKey, bound)
      return { total: total.toString(), decryptedAs: viewer }
    }
  }
  return {}
}

/**
 * Ask the holder's signer what the balance decrypts to, when the signer
 * keeps the holder's confidential key and can report it.
 *
 * @param host - The client the read runs against.
 * @param tokenID - The MPT issuance id.
 * @param holder - The holder's address.
 * @returns The amounts the signer reported; empty when the holder is not
 *   such an account, or its signer reported nothing.
 */
async function signerView(
  host: SubmissionHost,
  tokenID: string,
  holder: string,
): Promise<DecryptedView> {
  const account = signerHeldAccount(host, holder)
  const amounts = await account?.signer.readConfidentialBalance?.({
    account,
    mptIssuanceID: tokenID,
  })
  const { spending, inbox } = amounts ?? {}
  if (spending === undefined && inbox === undefined) {
    return {}
  }
  return {
    spending: spending?.toString(),
    inbox: inbox?.toString(),
    total:
      spending === undefined || inbox === undefined
        ? undefined
        : (spending + inbox).toString(),
    decryptedAs: 'holder',
  }
}

/** A holding's confidential balance as the ledger has it, and whose it is. */
interface LedgerBalance {
  /** The MPT issuance id. */
  readonly tokenID: string
  /** The holder's address. */
  readonly holder: string
  /** The token's issuance. */
  readonly issuance: IssuanceNode
  /** The holder's `MPToken`. */
  readonly holding: HoldingNode
}

/**
 * Work out what can be read of a holding's confidential balance: with the
 * holder's key bound on this client, else from a signer that keeps that key,
 * else with the issuer's or the auditor's key.
 *
 * @param host - The client the read runs against.
 * @param balance - The balance as the ledger has it.
 * @returns The amounts that could be read; empty when none could.
 */
async function readableView(
  host: SubmissionHost,
  balance: LedgerBalance,
): Promise<DecryptedView> {
  const { tokenID, holder, issuance, holding } = balance
  const keys = host.confidentialKeys
  const registered = holding.HolderEncryptionKey
  // Only a balance that exists has anything for a signer to report, and a
  // key bound here reads it straight off the ledger.
  if (
    registered !== undefined &&
    keys?.findByPublicKey(registered) === undefined
  ) {
    const view = await signerView(host, tokenID, holder)
    if (view.decryptedAs !== undefined) {
      return view
    }
  }
  return decryptView(keys, issuance, holding)
}

/**
 * Read a holder's confidential balance of a token and decrypt what the keys
 * bound on this client can see, or what the holder's signer reports when it
 * keeps the key. No signer required for the read itself.
 *
 * @param host - The client the read runs against.
 * @param params - The issuance and the holder (default: the primary account).
 * @returns The balance, or `undefined` data if the account does not hold the token.
 */
export async function retrieveConfidentialBalance(
  host: SubmissionHost,
  params: TokenConfidentialBalanceParams,
): Promise<TokenConfidentialBalanceResult> {
  const holder = readAccountAddress(host, params.holder)
  const tokenID = params.mptIssuanceId
  // One ledger for both reads: the issuance's total bounds the decryption of
  // the balance, so it must not come from an earlier ledger than the balance.
  const ledgerIndex = await validatedLedgerIndex(host.ledger)
  const [issuance, holding] = await Promise.all([
    readIssuance(host, tokenID, { ledgerIndex }),
    readHolding(host, { mptIssuanceId: tokenID, account: holder, ledgerIndex }),
  ])
  if (issuance === undefined || holding === undefined) {
    return { tokenID, holder, data: undefined }
  }
  return {
    tokenID,
    holder,
    data: {
      ...(await readableView(host, { tokenID, holder, issuance, holding })),
      version: holding.ConfidentialBalanceVersion ?? 0,
      holderEncryptionKey: holding.HolderEncryptionKey,
      raw: rawCiphertexts(holding),
    },
  }
}

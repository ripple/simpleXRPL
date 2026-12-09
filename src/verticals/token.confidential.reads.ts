import { decryptAmount, encryptsZero } from '../confidential/build.js'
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
 * Read a holder's confidential balance of a token and decrypt what the keys
 * bound on this client can see. No signer required.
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
      ...(await decryptView(host.confidentialKeys, issuance, holding)),
      version: holding.ConfidentialBalanceVersion ?? 0,
      holderEncryptionKey: holding.HolderEncryptionKey,
      raw: rawCiphertexts(holding),
    },
  }
}

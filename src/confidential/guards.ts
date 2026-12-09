import type { ConfidentialKeypair } from 'xrpl'

import type { Account } from '../domain/index.js'
import {
  ConfidentialKeyError,
  IntentValidationError,
  SignerCapabilityError,
} from '../errors.js'
import type { SubmissionHost } from '../pipeline/index.js'

import {
  hasLedgerFlag,
  LSF_MPT_CAN_HOLD_CONFIDENTIAL_BALANCE,
  readHolding,
  readIssuance,
} from './ledger-state.js'
import type { HoldingNode, IssuanceNode } from './ledger-state.js'

/**
 * Confidential operations are built in this process and signed like any other
 * transaction, which today only the local and external (KMS/HSM) signers do.
 *
 * @param account - The account the operation acts as.
 * @param operation - The operation's name, for the error message.
 * @throws {@link SignerCapabilityError} for any other signer.
 */
export function assertConfidentialSigner(
  account: Account,
  operation: string,
): void {
  const { kind } = account.signer
  if (kind !== 'local' && kind !== 'external') {
    throw new SignerCapabilityError(
      `${operation} is supported for local and external (KMS/HSM) signers ` +
        `only; ${account.address} is a ${kind} account.`,
    )
  }
}

/**
 * The confidential key bound to an account on this client.
 *
 * @param host - The client holding the keys.
 * @param address - The account's r-address.
 * @param operation - The operation's name, for the error message.
 * @returns The keypair.
 * @throws {@link ConfidentialKeyError} if no key is bound to the account.
 */
export function requireConfidentialKey(
  host: SubmissionHost,
  address: string,
  operation: string,
): ConfidentialKeypair {
  const keypair = host.confidentialKeys?.get(address)
  if (keypair === undefined) {
    throw new ConfidentialKeyError(
      `${operation} needs the confidential key of ${address}, and none is ` +
        'bound on this client. Pass its seed in `confidentialKeys` at init, ' +
        'or to account.bindConfidentialKey. Only an account that has never ' +
        'registered one needs a new key, from account.createConfidentialKey.',
    )
  }
  return keypair
}

/**
 * Check that the key bound on this client is the one the ledger has on record.
 * Building a proof with any other key cannot succeed, and finding that out
 * the slow way means a full balance decryption first.
 *
 * @param registered - The public key on the ledger, if one is registered.
 * @param keypair - The keypair bound on this client.
 * @param owner - Whose key it is, for the error message.
 * @throws {@link ConfidentialKeyError} if the two differ.
 */
export function assertKeyMatchesLedger(
  registered: string | undefined,
  keypair: ConfidentialKeypair,
  owner: string,
): void {
  if (
    registered !== undefined &&
    registered.toUpperCase() !== keypair.publicKey.toUpperCase()
  ) {
    throw new ConfidentialKeyError(
      `The confidential key bound for ${owner} is not the one registered on ` +
        `the ledger (${registered}). Bind the seed that key was derived from.`,
    )
  }
}

/**
 * Read an issuance that must exist.
 *
 * @param host - The client the read runs against.
 * @param mptIssuanceId - The MPT issuance id.
 * @returns The issuance.
 * @throws {@link IntentValidationError} if there is no such issuance.
 */
export async function requireIssuance(
  host: SubmissionHost,
  mptIssuanceId: string,
): Promise<IssuanceNode> {
  const issuance = await readIssuance(host, mptIssuanceId)
  if (issuance === undefined) {
    throw new IntentValidationError(
      `MPT issuance ${mptIssuanceId} was not found on the ledger.`,
    )
  }
  return issuance
}

/**
 * Read an issuance that must be ready for confidential balances: it allows
 * them and its issuer has registered an encryption key.
 *
 * @param host - The client the read runs against.
 * @param mptIssuanceId - The MPT issuance id.
 * @returns The issuance.
 * @throws {@link IntentValidationError} if it is missing or not ready.
 */
export async function requireConfidentialIssuance(
  host: SubmissionHost,
  mptIssuanceId: string,
): Promise<IssuanceNode> {
  const issuance = await requireIssuance(host, mptIssuanceId)
  if (!hasLedgerFlag(issuance.Flags, LSF_MPT_CAN_HOLD_CONFIDENTIAL_BALANCE)) {
    throw new IntentValidationError(
      `MPT issuance ${mptIssuanceId} does not allow confidential balances. ` +
        'Issue the token with `allowConfidentialBalance: true`, or have its ' +
        'issuer call Token.enableConfidential.',
    )
  }
  if (issuance.IssuerEncryptionKey === undefined) {
    throw new IntentValidationError(
      `MPT issuance ${mptIssuanceId} has no issuer encryption key yet, so ` +
        'no confidential operation can run on it. Its issuer registers the ' +
        'key with Token.enableConfidential.',
    )
  }
  return issuance
}

/**
 * The issuer cannot hold a confidential balance of its own token.
 *
 * @param issuance - The issuance.
 * @param address - The account about to act as a holder.
 * @param operation - The operation's name, for the error message.
 * @throws {@link IntentValidationError} if the account is the issuer.
 */
export function assertNotIssuer(
  issuance: IssuanceNode,
  address: string,
  operation: string,
): void {
  if (issuance.Issuer === address) {
    throw new IntentValidationError(
      `${operation} cannot run as the token's issuer: an issuer cannot hold ` +
        'a confidential balance of its own token. Send the tokens to a ' +
        'holder account with Token.transfer, then run this from that account.',
    )
  }
}

/**
 * Read an account's holding of a token, which must exist.
 *
 * @param host - The client the read runs against.
 * @param mptIssuanceId - The MPT issuance id.
 * @param address - The holder's r-address.
 * @returns The holding.
 * @throws {@link IntentValidationError} if the account does not hold the token.
 */
export async function requireHolding(
  host: SubmissionHost,
  mptIssuanceId: string,
  address: string,
): Promise<HoldingNode> {
  const holding = await readHolding(host, {
    mptIssuanceId,
    account: address,
  })
  if (holding === undefined) {
    throw new IntentValidationError(
      `${address} does not hold MPT issuance ${mptIssuanceId}. The account ` +
        'opts in with Token.authorize first.',
    )
  }
  return holding
}

/**
 * Read a holding that must already carry a confidential balance: its account
 * has converted at least once, which is what registers its encryption key.
 *
 * @param host - The client the read runs against.
 * @param mptIssuanceId - The MPT issuance id.
 * @param address - The holder's r-address.
 * @returns The holding.
 * @throws {@link IntentValidationError} if the account has no confidential balance.
 */
export async function requireConfidentialHolding(
  host: SubmissionHost,
  mptIssuanceId: string,
  address: string,
): Promise<HoldingNode> {
  const holding = await requireHolding(host, mptIssuanceId, address)
  if (holding.HolderEncryptionKey === undefined) {
    throw new IntentValidationError(
      `${address} has no confidential balance of MPT issuance ` +
        `${mptIssuanceId} yet. The account sets one up with ` +
        'Token.convertToConfidential (an amount of 0 is enough).',
    )
  }
  return holding
}

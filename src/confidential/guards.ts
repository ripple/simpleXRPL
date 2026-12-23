import type { ConfidentialKeypair } from 'xrpl'

import type { Account, ConfidentialOperation } from '../domain/index.js'
import {
  AccountNotFoundError,
  ConfidentialKeyError,
  IntentValidationError,
  NoSignerError,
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
 * Whether an account's signer holds its confidential key and builds the
 * transactions itself, instead of this client holding the key.
 *
 * @param account - The account.
 * @returns `true` if the signer carries out confidential operations.
 */
export function signerHoldsKey(account: Account): boolean {
  return account.signer.submitConfidential !== undefined
}

/**
 * One of the client's own accounts whose signer holds its confidential key,
 * instead of this client holding it.
 *
 * @param host - The client.
 * @param address - The account's r-address.
 * @returns The account, or `undefined` when the client has no signer for the
 *   address or its signer leaves the key to the client.
 * @throws Whatever resolving the account throws, other than not finding it.
 */
export function signerHeldAccount(
  host: SubmissionHost,
  address: string,
): Account | undefined {
  try {
    const account = host.resolveAccount({ address })
    return signerHoldsKey(account) ? account : undefined
  } catch (error) {
    // A read-only client, or an address it has no signer for.
    if (
      error instanceof NoSignerError ||
      error instanceof AccountNotFoundError
    ) {
      return undefined
    }
    throw error
  }
}

/**
 * Have an account's signer create the confidential key it will hold for the
 * account.
 *
 * @param account - An account whose signer holds its confidential key.
 * @returns The key's public half (33 bytes, uppercase hex).
 * @throws {@link SignerCapabilityError} if the signer cannot create one.
 */
export async function provisionSignerKey(account: Account): Promise<string> {
  const { signer, address } = account
  if (signer.provisionConfidentialKey === undefined) {
    throw new SignerCapabilityError(
      `${address}'s ${signer.kind} signer holds its confidential key and ` +
        'offers no way to create one from here.',
    )
  }
  return signer.provisionConfidentialKey(account)
}

/**
 * A confidential operation needs someone to build its proof: this process,
 * for an account signed locally or by an external (KMS/HSM) signer, or a
 * signer that holds the confidential key itself, as Ripple Custody does.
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
  if (kind !== 'local' && kind !== 'external' && !signerHoldsKey(account)) {
    throw new SignerCapabilityError(
      `${operation} is supported for local, external (KMS/HSM) and Ripple ` +
        `Custody signers only; ${account.address} is a ${kind} account.`,
    )
  }
}

/**
 * Have the account's signer refuse an operation it could never carry out,
 * before a merge or a lock is submitted ahead of it. A signer that leaves
 * the building to this client has nothing to refuse here.
 *
 * @param account - The account the operation acts as.
 * @param operation - The operation about to be submitted.
 * @throws Whatever the signer refuses the operation with.
 */
export function assertSignerCarries(
  account: Account,
  operation: ConfidentialOperation,
): void {
  account.signer.checkConfidential?.(operation)
}

/**
 * Have the account's signer say, as an operation is queued for a Batch,
 * whether it can carry it inside one. A signer that holds the confidential
 * key has to say so itself: without its word the operation is refused, since
 * nothing on this client can build it. A signer that leaves the building to
 * this client has nothing to refuse here.
 *
 * @param account - The account the operation acts as.
 * @param operation - The operation being queued.
 * @throws {@link SignerCapabilityError} if the signer holds the key and has
 *   no check to ask.
 * @throws Whatever the signer refuses the operation with.
 */
export function assertSignerCarriesInBatch(
  account: Account,
  operation: ConfidentialOperation,
): void {
  const { signer, address } = account
  if (signerHoldsKey(account) && signer.checkConfidential === undefined) {
    throw new SignerCapabilityError(
      `A confidential token operation cannot go in a Batch for ${address}: ` +
        `its ${signer.kind} signer holds the confidential key and does not ` +
        'take such an operation inside a Batch. Submit the operation on ' +
        'its own.',
    )
  }
  signer.checkConfidential?.(operation, { inBatch: true })
}

/**
 * The confidential key an account acts with. Its public half is always
 * known; the keypair only when this client holds the key.
 */
export interface ConfidentialKeyRef {
  /** The public key (33 bytes, uppercase hex). */
  readonly publicKey: string

  /** The keypair, absent when the account's signer holds the key. */
  readonly keypair?: ConfidentialKeypair
}

/**
 * The confidential key of an account: the one its signer holds, when the
 * signer keeps confidential keys itself, else the one bound on this client.
 *
 * @param host - The client holding the bound keys.
 * @param account - The account.
 * @param operation - The operation's name, for the error message.
 * @returns The key.
 * @throws {@link ConfidentialKeyError} if the account has no key.
 */
export async function requireConfidentialKey(
  host: SubmissionHost,
  account: Account,
  operation: string,
): Promise<ConfidentialKeyRef> {
  const { address, signer } = account
  if (signer.confidentialPublicKey !== undefined) {
    const publicKey = await signer.confidentialPublicKey(account)
    if (publicKey === undefined) {
      throw new ConfidentialKeyError(
        `${operation} needs a confidential key for ${address}, and its ` +
          `${signer.kind} signer holds none yet. Create one with ` +
          'account.createConfidentialKey.',
      )
    }
    return { publicKey }
  }
  const keypair = host.confidentialKeys?.get(address)
  if (keypair === undefined) {
    throw new ConfidentialKeyError(
      `${operation} needs the confidential key of ${address}, and none is ` +
        'bound on this client. Pass its seed in `confidentialKeys` at init, ' +
        'or to account.bindConfidentialKey. Only an account that has never ' +
        'registered one needs a new key, from account.createConfidentialKey.',
    )
  }
  return { publicKey: keypair.publicKey, keypair }
}

/**
 * Check that the key an account acts with is the one the ledger has on record.
 * Building a proof with any other key cannot succeed, and finding that out
 * the slow way means a full balance decryption first.
 *
 * @param registered - The public key on the ledger, if one is registered.
 * @param key - The key the account acts with.
 * @param owner - Whose key it is, for the error message.
 * @throws {@link ConfidentialKeyError} if the two differ.
 */
export function assertKeyMatchesLedger(
  registered: string | undefined,
  key: ConfidentialKeyRef,
  owner: string,
): void {
  if (
    registered === undefined ||
    registered.toUpperCase() === key.publicKey.toUpperCase()
  ) {
    return
  }
  const remedy =
    key.keypair === undefined
      ? "The key was registered from outside the account's signer, which " +
        'holds a different one and cannot build proofs for this balance.'
      : 'Bind the seed that key was derived from.'
  throw new ConfidentialKeyError(
    `The confidential key held for ${owner} is not the one registered on ` +
      `the ledger (${registered}). ${remedy}`,
  )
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

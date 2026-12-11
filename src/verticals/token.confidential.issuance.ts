import { MPTokenIssuanceSetFlags } from 'xrpl'
import type { MPTokenIssuanceSet } from 'xrpl'

import {
  assertConfidentialSigner,
  requireConfidentialKey,
  requireIssuance,
  signerHoldsKey,
} from '../confidential/guards.js'
import { normalizeConfidentialPublicKey } from '../confidential/keys.js'
import {
  hasLedgerFlag,
  LSF_MPT_CAN_HOLD_CONFIDENTIAL_BALANCE,
} from '../confidential/ledger-state.js'
import type { IssuanceNode } from '../confidential/ledger-state.js'
import { submitOptions } from '../confidential/submit.js'
import type { Account, SubmissionResult } from '../domain/index.js'
import { ConfidentialKeyError, IntentValidationError } from '../errors.js'
import type {
  ConfidentialSubmitOptions,
  SubmissionHost,
} from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'

import type {
  TokenEnableConfidentialIntent,
  TokenEnableConfidentialParams,
} from './token.confidential.types.js'
import type { TokenIssueParams, TokenWriteOptions } from './token.types.js'

/** The encryption keys an issuer registers on its token. */
export interface IssuanceKeys {
  readonly issuerEncryptionKey: string
  readonly auditorEncryptionKey?: string
}

/**
 * The issuer key to register for an issuer whose signer holds its
 * confidential key: that key, and no other. A different one would leave the
 * signer unable to claw back, since it builds the proof with the key it holds.
 *
 * @param host - The client the operation runs against.
 * @param issuer - The issuing account.
 * @param given - The key the caller passed, if any.
 * @returns The key the signer holds.
 * @throws {@link ConfidentialKeyError} if the signer holds no key yet, or the
 *   caller passed a different one.
 */
async function signerHeldIssuerKey(
  host: SubmissionHost,
  issuer: Account,
  given: string | undefined,
): Promise<string> {
  const held = await requireConfidentialKey(
    host,
    issuer,
    "Registering a token's encryption keys",
  )
  if (
    given !== undefined &&
    normalizeConfidentialPublicKey(given, 'issuerEncryptionKey') !==
      held.publicKey.toUpperCase()
  ) {
    throw new ConfidentialKeyError(
      `The ${issuer.signer.kind} signer of ${issuer.address} registers the ` +
        'confidential key it holds for the account as the issuer key. Leave ' +
        '`issuerEncryptionKey` out.',
    )
  }
  return held.publicKey
}

/**
 * Resolve the keys to register on an issuance: the issuer's defaults to the
 * issuer account's own confidential key, so the secret needed for clawback
 * is one this client, or the account's signer, holds; the auditor's is the
 * caller's to supply.
 *
 * @param host - The client holding the bound keys.
 * @param issuer - The issuing account.
 * @param keys - The keys the caller passed, if any.
 * @returns The keys, validated and in the ledger's hex form.
 * @throws {@link ConfidentialKeyError} if no issuer key is given, bound or
 *   held by the signer, or a key is malformed.
 */
export async function resolveIssuanceKeys(
  host: SubmissionHost,
  issuer: Account,
  keys: Partial<IssuanceKeys>,
): Promise<IssuanceKeys> {
  const issuerKey = signerHoldsKey(issuer)
    ? await signerHeldIssuerKey(host, issuer, keys.issuerEncryptionKey)
    : (keys.issuerEncryptionKey ??
      host.confidentialKeys?.publicKey(issuer.address))
  if (issuerKey === undefined) {
    throw new ConfidentialKeyError(
      'A token with confidential balances needs an issuer encryption key. ' +
        'Pass `issuerEncryptionKey`, or bind a confidential key to ' +
        `${issuer.address} (\`confidentialKeys\` at init, or ` +
        'account.createConfidentialKey).',
    )
  }
  return {
    issuerEncryptionKey: normalizeConfidentialPublicKey(
      issuerKey,
      'issuerEncryptionKey',
    ),
    auditorEncryptionKey:
      keys.auditorEncryptionKey === undefined
        ? undefined
        : normalizeConfidentialPublicKey(
            keys.auditorEncryptionKey,
            'auditorEncryptionKey',
          ),
  }
}

/** A key registration to submit. */
interface KeyRegistration {
  readonly issuer: Account
  readonly mptIssuanceId: string
  readonly keys: IssuanceKeys
  /** Also turn confidential balances on, for a token that lacks the flag. */
  readonly enable: boolean
  /** The caller's per-submission options. */
  readonly options?: ConfidentialSubmitOptions
}

/**
 * Submit the `MPTokenIssuanceSet` that registers an issuance's encryption
 * keys, and turns confidential balances on when asked to.
 *
 * @param host - The client the operation runs against.
 * @param registration - The issuer, the issuance and the keys.
 * @returns The submission result.
 */
export async function registerIssuanceKeys(
  host: SubmissionHost,
  registration: KeyRegistration,
): Promise<SubmissionResult> {
  const { issuer, keys } = registration
  const transaction: MPTokenIssuanceSet = {
    TransactionType: 'MPTokenIssuanceSet',
    Account: issuer.address,
    MPTokenIssuanceID: registration.mptIssuanceId,
    IssuerEncryptionKey: keys.issuerEncryptionKey,
  }
  if (keys.auditorEncryptionKey !== undefined) {
    transaction.AuditorEncryptionKey = keys.auditorEncryptionKey
  }
  if (registration.enable) {
    transaction.Flags =
      MPTokenIssuanceSetFlags.tfMPTSetCanHoldConfidentialBalance
  }
  return submitTransaction(host, {
    ...registration.options,
    transaction,
    account: issuer,
  })
}

/**
 * Check an issuance can take its encryption keys from this account.
 *
 * @param issuance - The issuance.
 * @param issuer - The account registering the keys.
 * @param mptIssuanceId - The MPT issuance id, for error messages.
 * @returns Whether the issuance already allows confidential balances.
 * @throws {@link IntentValidationError} if the keys cannot be registered.
 */
function assertCanRegisterKeys(
  issuance: IssuanceNode,
  issuer: string,
  mptIssuanceId: string,
): boolean {
  if (issuance.Issuer !== issuer) {
    throw new IntentValidationError(
      `Token.enableConfidential runs as the token's issuer (${issuance.Issuer}).`,
    )
  }
  if (issuance.IssuerEncryptionKey !== undefined) {
    throw new IntentValidationError(
      `MPT issuance ${mptIssuanceId} already has its issuer encryption key ` +
        'registered; it cannot be replaced.',
    )
  }
  const allowed = hasLedgerFlag(
    issuance.Flags,
    LSF_MPT_CAN_HOLD_CONFIDENTIAL_BALANCE,
  )
  if (!allowed && (issuance.TransferFee ?? 0) > 0) {
    throw new IntentValidationError(
      `MPT issuance ${mptIssuanceId} charges a transfer fee, which cannot ` +
        'be combined with confidential balances.',
    )
  }
  return allowed
}

/**
 * Register an issuance's encryption keys, turning confidential balances on
 * first if the token was created without them. See
 * {@link Token.enableConfidential}.
 *
 * @param host - The client the operation runs against.
 * @param params - The issuance and the keys.
 * @param options - Issuer account and idempotency key.
 * @returns The submission result.
 */
export async function enableConfidential(
  host: SubmissionHost,
  params: TokenEnableConfidentialParams,
  options?: TokenWriteOptions,
): Promise<SubmissionResult<TokenEnableConfidentialIntent>> {
  const { mptIssuanceId } = params
  const issuer = host.resolveAccount(options?.from)
  assertConfidentialSigner(issuer, 'Token.enableConfidential')
  const keys = await resolveIssuanceKeys(host, issuer, params)
  const issuance = await requireIssuance(host, mptIssuanceId)
  const allowed = assertCanRegisterKeys(issuance, issuer.address, mptIssuanceId)
  const result = await registerIssuanceKeys(host, {
    issuer,
    mptIssuanceId,
    keys,
    enable: !allowed,
    options: submitOptions(options),
  })
  return withIntent(result, { mptIssuanceId, ...keys })
}

/**
 * The keys `Token.issue` registers after creating the issuance, for a token
 * issued with `allowConfidentialBalance`. Everything that could stop the
 * registration is checked here, before the issuance is created: a token left
 * with the flag and no keys is of no use until the keys are registered.
 *
 * @param host - The client holding the bound keys.
 * @param issuer - The issuing account.
 * @param params - The issuance settings.
 * @returns The keys to register, or `undefined` for a token without
 *   confidential balances.
 * @throws {@link IntentValidationError} if the confidential settings conflict.
 */
export async function confidentialIssueKeys(
  host: SubmissionHost,
  issuer: Account,
  params: TokenIssueParams,
): Promise<IssuanceKeys | undefined> {
  if (!(params.allowConfidentialBalance ?? false)) {
    if (
      params.issuerEncryptionKey !== undefined ||
      params.auditorEncryptionKey !== undefined
    ) {
      throw new IntentValidationError(
        'issuerEncryptionKey and auditorEncryptionKey apply only to a token ' +
          'issued with `allowConfidentialBalance: true`.',
      )
    }
    return undefined
  }
  assertConfidentialSigner(issuer, 'Token.issue with allowConfidentialBalance')
  if ((params.transferFee ?? 0) > 0) {
    throw new IntentValidationError(
      'A token cannot have both a transfer fee and confidential balances: ' +
        'drop `transferFee` or `allowConfidentialBalance`.',
    )
  }
  return resolveIssuanceKeys(host, issuer, params)
}

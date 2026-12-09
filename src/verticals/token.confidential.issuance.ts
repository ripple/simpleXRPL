import { MPTokenIssuanceSetFlags } from 'xrpl'
import type { MPTokenIssuanceSet } from 'xrpl'

import {
  assertConfidentialSigner,
  requireIssuance,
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
 * Resolve the keys to register on an issuance: the issuer's defaults to the
 * confidential key bound to the issuer account, so the secret needed for
 * clawback is one this client holds; the auditor's is the caller's to supply.
 *
 * @param host - The client holding the bound keys.
 * @param issuer - The issuer's r-address.
 * @param keys - The keys the caller passed, if any.
 * @returns The keys, validated and in the ledger's hex form.
 * @throws {@link ConfidentialKeyError} if no issuer key is given or bound, or
 *   a key is malformed.
 */
export function resolveIssuanceKeys(
  host: SubmissionHost,
  issuer: string,
  keys: Partial<IssuanceKeys>,
): IssuanceKeys {
  const issuerKey =
    keys.issuerEncryptionKey ?? host.confidentialKeys?.publicKey(issuer)
  if (issuerKey === undefined) {
    throw new ConfidentialKeyError(
      'A token with confidential balances needs an issuer encryption key. ' +
        `Pass \`issuerEncryptionKey\`, or bind a confidential key to ${issuer} ` +
        '(`confidentialKeys` at init, or account.createConfidentialKey).',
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
  const keys = resolveIssuanceKeys(host, issuer.address, params)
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
export function confidentialIssueKeys(
  host: SubmissionHost,
  issuer: Account,
  params: TokenIssueParams,
): IssuanceKeys | undefined {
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
  return resolveIssuanceKeys(host, issuer.address, params)
}

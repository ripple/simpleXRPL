import { MPTokenIssuanceSetFlags } from 'xrpl'
import type { ConfidentialKeypair, MPTokenIssuanceSet } from 'xrpl'

import { encryptsZero } from '../confidential/build.js'
import {
  assertConfidentialSigner,
  assertKeyMatchesLedger,
  assertNotIssuer,
  requireConfidentialHolding,
  requireConfidentialIssuance,
  requireConfidentialKey,
  requireHolding,
} from '../confidential/guards.js'
import {
  committedBefore,
  mergeInboxFirst,
  mptBaseUnits,
  resolveHolder,
  resolveSpender,
} from '../confidential/holder.js'
import type { Spender } from '../confidential/holder.js'
import {
  hasLedgerFlag,
  LSF_MPT_CAN_CLAWBACK,
  LSF_MPT_CAN_LOCK,
  LSF_MPT_LOCKED,
} from '../confidential/ledger-state.js'
import type { HoldingNode, IssuanceNode } from '../confidential/ledger-state.js'
import {
  assertNoExtraStepInBatch,
  earlierStepOptions,
  isQueueing,
  submitConfidential,
  submitOptions,
} from '../confidential/submit.js'
import type { Account, SubmissionResult } from '../domain/index.js'
import { IntentValidationError } from '../errors.js'
import { continueMultiStep } from '../orchestration/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'

import type {
  TokenConfidentialClawbackIntent,
  TokenConfidentialClawbackParams,
  TokenConfidentialTransferIntent,
  TokenConfidentialTransferParams,
  TokenConvertToConfidentialIntent,
  TokenConvertToConfidentialParams,
  TokenConvertToPublicIntent,
  TokenConvertToPublicParams,
  TokenMergeInboxParams,
} from './token.confidential.types.js'
import type { TokenWriteOptions } from './token.types.js'

/**
 * Move part of an account's public balance of a token into its confidential
 * balance. See {@link Token.convertToConfidential}.
 *
 * @param host - The client the operation runs against.
 * @param params - The amount to convert.
 * @param options - Source account and idempotency key.
 * @returns The submission result.
 */
export async function convertToConfidential(
  host: SubmissionHost,
  params: TokenConvertToConfidentialParams,
  options?: TokenWriteOptions,
): Promise<SubmissionResult<TokenConvertToConfidentialIntent>> {
  const operation = 'Token.convertToConfidential'
  const { mptIssuanceId, baseUnits } = mptBaseUnits(params.amount, operation)
  const { account, keypair } = await resolveHolder(host, operation, {
    from: options?.from,
    mptIssuanceId,
  })
  const holding = await requireHolding(host, mptIssuanceId, account.address)
  assertKeyMatchesLedger(holding.HolderEncryptionKey, keypair, account.address)
  const { result, transaction } = await submitConfidential(host, {
    operation: {
      operation: 'convert',
      account: account.address,
      amount: baseUnits,
      holderKeypair: keypair,
      mptIssuanceID: mptIssuanceId,
    },
    account,
    options: submitOptions(options),
  })
  return withIntent(result, {
    mptIssuanceId,
    amount: params.amount.value,
    keyRegistered:
      transaction?.TransactionType === 'ConfidentialMPTConvert' &&
      transaction.HolderEncryptionKey !== undefined,
  })
}

/**
 * Fold an account's received confidential funds into its spendable balance.
 * See {@link Token.mergeInbox}.
 *
 * @param host - The client the operation runs against.
 * @param params - The issuance.
 * @param options - Source account and idempotency key.
 * @returns The submission result.
 */
export async function mergeInbox(
  host: SubmissionHost,
  params: TokenMergeInboxParams,
  options?: TokenWriteOptions,
): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
  const operation = 'Token.mergeInbox'
  const { mptIssuanceId } = params
  const account = host.resolveAccount(options?.from)
  assertConfidentialSigner(account, operation)
  const issuance = await requireConfidentialIssuance(host, mptIssuanceId)
  assertNotIssuer(issuance, account.address, operation)
  await requireConfidentialHolding(host, mptIssuanceId, account.address)
  const { result } = await submitConfidential(host, {
    operation: {
      operation: 'mergeInbox',
      account: account.address,
      mptIssuanceID: mptIssuanceId,
    },
    account,
    options: submitOptions(options),
  })
  return withIntent(result, { mptIssuanceId })
}

/**
 * Check that a confidential transfer has somewhere to land before anything
 * is submitted or proven: the destination is another holder, and it already
 * has a confidential balance for the amount to be encrypted to. Inside a
 * Batch an earlier operation may be what sets that balance up, so there the
 * destination only has to hold the token.
 *
 * @param host - The client the operation runs against.
 * @param spender - The sending holder.
 * @param destination - The destination r-address.
 * @throws {@link IntentValidationError} if the destination cannot receive.
 */
async function assertCanReceive(
  host: SubmissionHost,
  spender: Spender,
  destination: string,
): Promise<void> {
  if (
    destination === spender.account.address ||
    destination === spender.issuance.Issuer
  ) {
    throw new IntentValidationError(
      'Token.confidentialTransfer sends to another holder: the destination ' +
        "cannot be the sending account or the token's issuer.",
    )
  }
  const readDestination = isQueueing(host)
    ? requireHolding
    : requireConfidentialHolding
  await readDestination(host, spender.mptIssuanceId, destination)
}

/**
 * Send a hidden amount from an account's confidential balance to another
 * holder. See {@link Token.confidentialTransfer}.
 *
 * @param host - The client the operation runs against.
 * @param params - The destination, the amount and whether to merge first.
 * @param options - Source account and idempotency key.
 * @returns The send's submission result.
 */
export async function confidentialTransfer(
  host: SubmissionHost,
  params: TokenConfidentialTransferParams,
  options?: TokenWriteOptions,
): Promise<SubmissionResult<TokenConfidentialTransferIntent>> {
  const operation = 'Token.confidentialTransfer'
  const { mptIssuanceId, baseUnits } = mptBaseUnits(params.amount, operation)
  const spender = await resolveSpender(host, operation, {
    from: options?.from,
    mptIssuanceId,
  })
  await assertCanReceive(host, spender, params.to)
  const merge = await mergeInboxFirst(host, spender, {
    mergeFirst: params.mergeFirst,
    options,
  })
  const { result } = await continueMultiStep(committedBefore(merge), async () =>
    submitConfidential(host, {
      operation: {
        operation: 'send',
        account: spender.account.address,
        destination: params.to,
        amount: baseUnits,
        senderKeypair: spender.keypair,
        mptIssuanceID: mptIssuanceId,
        destinationTag: params.destinationTag,
      },
      account: spender.account,
      options: submitOptions(options),
    }),
  )
  return withIntent(result, {
    mptIssuanceId,
    to: params.to,
    amount: params.amount.value,
    mergeTxHash: merge?.txHash,
  })
}

/**
 * Move part of an account's confidential balance back into its public
 * balance. See {@link Token.convertToPublic}.
 *
 * @param host - The client the operation runs against.
 * @param params - The amount and whether to merge first.
 * @param options - Source account and idempotency key.
 * @returns The conversion's submission result.
 */
export async function convertToPublic(
  host: SubmissionHost,
  params: TokenConvertToPublicParams,
  options?: TokenWriteOptions,
): Promise<SubmissionResult<TokenConvertToPublicIntent>> {
  const operation = 'Token.convertToPublic'
  const { mptIssuanceId, baseUnits } = mptBaseUnits(params.amount, operation)
  if (baseUnits === BigInt(0)) {
    // Checked here so a merge is not submitted ahead of a refusal.
    throw new IntentValidationError(`${operation} needs an amount above zero.`)
  }
  const spender = await resolveSpender(host, operation, {
    from: options?.from,
    mptIssuanceId,
  })
  const merge = await mergeInboxFirst(host, spender, {
    mergeFirst: params.mergeFirst,
    options,
  })
  const { result } = await continueMultiStep(committedBefore(merge), async () =>
    submitConfidential(host, {
      operation: {
        operation: 'convertBack',
        account: spender.account.address,
        amount: baseUnits,
        holderKeypair: spender.keypair,
        mptIssuanceID: mptIssuanceId,
      },
      account: spender.account,
      options: submitOptions(options),
    }),
  )
  return withIntent(result, {
    mptIssuanceId,
    amount: params.amount.value,
    mergeTxHash: merge?.txHash,
  })
}

/** An issuer about to claw back a holder's confidential balance. */
interface ClawbackContext {
  readonly issuer: Account
  readonly keypair: ConfidentialKeypair
  readonly issuance: IssuanceNode
  readonly holding: HoldingNode
  readonly options?: TokenWriteOptions
}

/**
 * Resolve the issuer and holder of a confidential clawback and check the
 * clawback can work: the account is the issuer and holds the issuer key, the
 * token allows clawback, and the holder has a confidential balance to burn.
 *
 * @param host - The client the operation runs against.
 * @param params - The issuance and the holder.
 * @param options - The caller's options, naming the issuer account.
 * @returns The issuer, its key, the issuance and the holder's holding.
 */
async function resolveClawback(
  host: SubmissionHost,
  params: TokenConfidentialClawbackParams,
  options?: TokenWriteOptions,
): Promise<ClawbackContext> {
  const operation = 'Token.confidentialClawback'
  const { mptIssuanceId, holder } = params
  const issuer = host.resolveAccount(options?.from)
  assertConfidentialSigner(issuer, operation)
  const keypair = requireConfidentialKey(host, issuer.address, operation)
  const issuance = await requireConfidentialIssuance(host, mptIssuanceId)
  if (issuance.Issuer !== issuer.address) {
    throw new IntentValidationError(
      `${operation} runs as the token's issuer (${issuance.Issuer}).`,
    )
  }
  if (!hasLedgerFlag(issuance.Flags, LSF_MPT_CAN_CLAWBACK)) {
    throw new IntentValidationError(
      `MPT issuance ${mptIssuanceId} was created without \`canClawback\`, ` +
        'so its balances cannot be clawed back.',
    )
  }
  assertKeyMatchesLedger(issuance.IssuerEncryptionKey, keypair, issuer.address)
  const holding = await requireConfidentialHolding(host, mptIssuanceId, holder)
  if (await encryptsZero(holding.IssuerEncryptedBalance, keypair.privateKey)) {
    throw new IntentValidationError(
      `${holder} has no confidential balance of MPT issuance ` +
        `${mptIssuanceId} to claw back.`,
    )
  }
  return { issuer, keypair, issuance, holding, options }
}

/**
 * Lock the holder ahead of a confidential clawback, when asked to and when
 * the holder is not locked already. Defaults to locking whenever the token
 * can be locked.
 *
 * @param host - The client the operation runs against.
 * @param params - The issuance, the holder and the `lockHolderFirst` choice.
 * @param context - The resolved clawback.
 * @returns The lock's result, or `undefined` when none was submitted.
 * @throws {@link IntentValidationError} if a lock is asked for on a token
 *   that cannot be locked, or inside a Batch.
 */
async function lockHolderFirst(
  host: SubmissionHost,
  params: TokenConfidentialClawbackParams,
  context: ClawbackContext,
): Promise<SubmissionResult | undefined> {
  if (isQueueing(host)) {
    // The caller queues the lock as its own operation, ahead of the clawback.
    assertNoExtraStepInBatch(
      params.lockHolderFirst,
      'Queue `op.token.lock` ahead of it instead of `lockHolderFirst`.',
    )
    return undefined
  }
  const canLock = hasLedgerFlag(context.issuance.Flags, LSF_MPT_CAN_LOCK)
  if (!(params.lockHolderFirst ?? canLock)) {
    return undefined
  }
  if (!canLock) {
    throw new IntentValidationError(
      `MPT issuance ${params.mptIssuanceId} was created without \`canLock\`, ` +
        'so the holder cannot be locked first. Pass `lockHolderFirst: false`.',
    )
  }
  if (hasLedgerFlag(context.holding.Flags, LSF_MPT_LOCKED)) {
    return undefined
  }
  const transaction: MPTokenIssuanceSet = {
    TransactionType: 'MPTokenIssuanceSet',
    Account: context.issuer.address,
    MPTokenIssuanceID: params.mptIssuanceId,
    Holder: params.holder,
    Flags: MPTokenIssuanceSetFlags.tfMPTLock,
  }
  return submitTransaction(host, {
    ...earlierStepOptions(context.options),
    transaction,
    account: context.issuer,
  })
}

/**
 * Burn a holder's whole confidential balance, as the token's issuer. See
 * {@link Token.confidentialClawback}.
 *
 * @param host - The client the operation runs against.
 * @param params - The issuance, the holder and whether to lock first.
 * @param options - Issuer account and idempotency key.
 * @returns The clawback's submission result.
 */
export async function confidentialClawback(
  host: SubmissionHost,
  params: TokenConfidentialClawbackParams,
  options?: TokenWriteOptions,
): Promise<SubmissionResult<TokenConfidentialClawbackIntent>> {
  const { mptIssuanceId, holder } = params
  const context = await resolveClawback(host, params, options)
  const lock = await lockHolderFirst(host, params, context)
  const { result, transaction } = await continueMultiStep(
    committedBefore(lock),
    async () =>
      submitConfidential(host, {
        operation: {
          operation: 'clawback',
          account: context.issuer.address,
          holder,
          issuerKeypair: context.keypair,
          mptIssuanceID: mptIssuanceId,
        },
        account: context.issuer,
        options: submitOptions(options),
      }),
  )
  return withIntent(result, {
    mptIssuanceId,
    holder,
    // Known only once the transaction is built: inside a Batch that is later.
    amount:
      transaction?.TransactionType === 'ConfidentialMPTClawback'
        ? transaction.MPTAmount
        : '0',
    lockTxHash: lock?.txHash,
  })
}

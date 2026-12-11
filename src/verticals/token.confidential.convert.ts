import type { Transaction } from 'xrpl'

import {
  assertKeyMatchesLedger,
  requireHolding,
} from '../confidential/guards.js'
import {
  committedBefore,
  mptBaseUnits,
  registerKeyFirst,
  resolveHolder,
} from '../confidential/holder.js'
import type { Holder } from '../confidential/holder.js'
import { submitConfidential, submitOptions } from '../confidential/submit.js'
import type { SubmissionResult } from '../domain/index.js'
import { continueMultiStep } from '../orchestration/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { withIntent } from '../pipeline/index.js'

import type {
  TokenConvertToConfidentialIntent,
  TokenConvertToConfidentialParams,
} from './token.confidential.types.js'
import type { TokenWriteOptions } from './token.types.js'

/**
 * The confidential key the ledger has for a holder about to convert, which
 * must be the one the holder acts with.
 *
 * @param host - The client the operation runs against.
 * @param holder - The converting holder.
 * @returns The registered key, or `undefined` before the first conversion.
 */
async function registeredKey(
  host: SubmissionHost,
  holder: Holder,
): Promise<string | undefined> {
  const { account, key, mptIssuanceId } = holder
  const holding = await requireHolding(host, mptIssuanceId, account.address)
  assertKeyMatchesLedger(holding.HolderEncryptionKey, key, account.address)
  return holding.HolderEncryptionKey
}

/**
 * Whether a conversion's transaction carried the holder's key, which is what
 * registers it.
 *
 * @param transaction - The conversion's transaction, if it is known.
 * @returns `true` if the transaction registered the key.
 */
function carriesKey(transaction: Transaction | undefined): boolean {
  return (
    transaction?.TransactionType === 'ConfidentialMPTConvert' &&
    transaction.HolderEncryptionKey !== undefined
  )
}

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
  const holder = await resolveHolder(host, operation, {
    from: options?.from,
    mptIssuanceId,
  })
  const { account, key } = holder
  const registered = await registeredKey(host, holder)
  const registration = await registerKeyFirst(host, holder, {
    registered,
    baseUnits,
    options,
  })
  const { result, transaction } = await continueMultiStep(
    committedBefore(registration),
    async () =>
      submitConfidential(host, {
        operation: {
          operation: 'convert',
          account: account.address,
          amount: baseUnits,
          mptIssuanceID: mptIssuanceId,
        },
        keypair: key.keypair,
        account,
        options: submitOptions(options),
      }),
  )
  return withIntent(result, {
    mptIssuanceId,
    amount: params.amount.value,
    keyRegistered: registration !== undefined || carriesKey(transaction),
    keyRegistrationTxHash: registration?.txHash,
  })
}

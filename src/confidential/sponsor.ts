import type { Transaction } from 'xrpl'

import type {
  ConfidentialOperation,
  SponsorshipSummary,
} from '../domain/index.js'
import { IntentValidationError } from '../errors.js'
import type {
  QueuedConfidentialOperation,
  SubmissionHost,
} from '../pipeline/index.js'
import { resolveSponsor } from '../sponsorship/resolve.js'
import type { SponsorRequest } from '../sponsorship/resolve.js'
import { sponsorshipSummary } from '../sponsorship/summary.js'

/** The transaction type each confidential operation submits. */
const TRANSACTION_TYPES = {
  convert: 'ConfidentialMPTConvert',
  convertBack: 'ConfidentialMPTConvertBack',
  send: 'ConfidentialMPTSend',
  clawback: 'ConfidentialMPTClawback',
  mergeInbox: 'ConfidentialMPTMergeInbox',
} as const satisfies Record<ConfidentialOperation['operation'], string>

/** A sponsor resolved for an operation a backend builds and signs itself. */
export interface ConfidentialSponsor {
  /** The sponsor and `SponsorFlags`, for the backend. */
  readonly sponsorship: { readonly sponsor: string; readonly flags: number }
  /** The summary for the result. */
  readonly summary: SponsorshipSummary
}

/**
 * Resolve the sponsor of a confidential operation that the account's signer
 * builds and signs itself. Such a backend authorizes the sponsor from a
 * budget only, so a sponsor that would have to co-sign is refused here.
 *
 * @param host - The client.
 * @param queued - The operation, its account and the caller's options.
 * @returns The sponsor for the backend, or `undefined` when none was named.
 * @throws {@link IntentValidationError} if the option is invalid, or the
 * budget cannot cover the fee.
 * @throws {@link SignerCapabilityError} if no budget covers it.
 */
export async function resolveConfidentialSponsor(
  host: SubmissionHost,
  queued: QueuedConfidentialOperation,
): Promise<ConfidentialSponsor | undefined> {
  const sponsor = queued.options?.sponsor
  if (sponsor === undefined) {
    return undefined
  }
  // The sponsor fields depend only on the transaction's type and account.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stand-in with what sponsor resolution reads
  const transaction = {
    TransactionType: TRANSACTION_TYPES[queued.operation.operation],
    Account: queued.account.address,
  } as Transaction
  const resolved = await resolveSponsor(host, queued.account, {
    transaction,
    sponsor,
  })
  const flags = resolved.transaction.SponsorFlags ?? 0
  return {
    sponsorship: { sponsor: resolved.sponsor, flags },
    summary: sponsorshipSummary({
      sponsor: resolved.sponsor,
      flags,
      cosigned: false,
    }),
  }
}

/**
 * Refuse a sponsor on a confidential operation queued for a Batch. Confidential
 * transactions can only have their fee sponsored, and inside a Batch the
 * submitter pays every fee.
 *
 * @param sponsor - The caller's sponsor option.
 * @param operation - The operation, for the error.
 * @throws {@link IntentValidationError} if a sponsor is named.
 */
export function refuseSponsorInBatch(
  sponsor: SponsorRequest | undefined,
  operation: ConfidentialOperation,
): void {
  if (sponsor !== undefined) {
    throw new IntentValidationError(
      `A ${TRANSACTION_TYPES[operation.operation]} can only have its fee ` +
        'sponsored, and inside a Batch the submitter pays every fee. Drop ' +
        'the `sponsor` option, or submit the operation on its own.',
    )
  }
}

/**
 * The sponsor option for a step an operation runs besides its own
 * transaction (a merge, a lock, a key registration). Those steps create
 * nothing, so the sponsor pays their fee only, and only when it pays the
 * operation's.
 *
 * @param sponsor - The caller's sponsor option.
 * @returns The option for the step, or `undefined` when the sponsor does not
 * pay fees.
 */
export function extraStepSponsor(
  sponsor: SponsorRequest | undefined,
): SponsorRequest | undefined {
  if (sponsor === undefined || sponsor.fee === false) {
    return undefined
  }
  return { account: sponsor.account, fee: true, reserve: false }
}

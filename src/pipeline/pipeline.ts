import { validate } from 'xrpl'
import type { Transaction } from 'xrpl'

import type {
  Account,
  FeeIntent,
  PartyRefs,
  SubmissionContext,
  SubmissionHandle,
  SubmissionResult,
  SponsorshipSummary,
} from '../domain/index.js'
import { IntentValidationError, SignerCapabilityError } from '../errors.js'
import { uuidV7 } from '../ids/index.js'
import {
  INNER_SPONSOR_SIGNATURE,
  sponsorBatchInner,
} from '../sponsorship/batch-inner.js'
import { PENDING_SPONSOR_SIGNATURE } from '../sponsorship/cosign.js'
import { assertBudgetFee, resolveSponsor } from '../sponsorship/resolve.js'
import type { ResolvedSponsor, SponsorRequest } from '../sponsorship/resolve.js'
import { SPF_SPONSOR_FEE } from '../sponsorship/rules.js'
import { summarizeResolved } from '../sponsorship/summary.js'

import { dispatch, isNativePath } from './dispatch.js'
import type { SubmissionPath } from './dispatch.js'
import type { SubmissionHost } from './host.js'

/**
 * A built transaction plus the resolved account and per-call options, handed to
 * {@link submitTransaction}.
 */
export interface SubmitRequest {
  /** The transaction built by the vertical. */
  readonly transaction: Transaction

  /** The resolved source account. */
  readonly account: Account

  /** Fee override; falls back to the custodian's default. */
  readonly fee?: FeeIntent

  /** Pre-flight the write through the backend's dry-run, where supported. */
  readonly dryRun?: boolean

  /** Free-form approval metadata for custodian intents. */
  readonly customProperties?: Record<string, unknown>

  /** Stable, client-generated id making a retry idempotent. */
  readonly idempotencyKey?: string

  /** How long to wait before handing control back. */
  readonly timeoutMs?: number

  /** Return a handle as soon as the intent is accepted, instead of blocking. */
  readonly async?: boolean

  /**
   * Auto-propose release of transfers this transaction produces that the
   * backend quarantined (Ripple Custody only); falls back to the custodian's
   * default.
   */
  readonly autoReleaseQuarantine?: boolean

  /**
   * The custodian references the transaction's addresses were resolved from,
   * by field (see `resolveParty`).
   */
  readonly partyRefs?: PartyRefs

  /**
   * Have another account pay this write's fee and reserve. The pipeline adds
   * `Sponsor` and `SponsorFlags`, and works out whether a budget covers the
   * write or the sponsor must co-sign.
   */
  readonly sponsor?: SponsorRequest
}

/**
 * Run a single built transaction through Validate → Dispatch → Resolve →
 * Sign+submit → Wait. Returns the custodian's transport result; callers attach
 * the vertical `intent` output via {@link withIntent}.
 *
 * A stable idempotency id is generated here (a time-ordered UUIDv7) unless the
 * caller supplied one, so it is fixed before the intent is created, surfaced on
 * the result, and reused verbatim on a retry — resolving to the same
 * intent instead of a duplicate.
 *
 * @param host - The client subset the pipeline runs against.
 * @param request - The transaction, resolved account, and per-call options.
 * @returns The submission result, carrying the `idempotencyKey` used.
 * @throws {@link IntentValidationError} if protocol validation fails.
 * @throws {@link SignerCapabilityError} if the custodian cannot sign the transactor.
 */
export async function submitTransaction(
  host: SubmissionHost,
  request: SubmitRequest,
): Promise<SubmissionResult> {
  if (host.capture !== undefined) {
    // Capture mode (see SubmissionHost.capture): add the sponsor fields an
    // inner transaction carries, validate as usual, then hand the built
    // submission to the host instead of signing it.
    const inner =
      request.sponsor === undefined
        ? { transaction: request.transaction, cosigns: false }
        : await sponsorBatchInner(host, request.account, {
            transaction: request.transaction,
            sponsor: request.sponsor,
          })
    // The placeholder is valid only once the transaction is marked as inner,
    // which happens when the Batch is assembled; it is added after this check.
    validateProtocol(inner.transaction)
    const transaction = inner.cosigns
      ? {
          ...inner.transaction,
          SponsorSignature: { ...INNER_SPONSOR_SIGNATURE },
        }
      : inner.transaction
    return host.capture({ ...request, transaction, sponsor: undefined })
  }
  const { account, resolved, context, sponsored } = await prepareSubmission(
    host,
    request,
  )
  const result = await account.signer.submitAndWait(resolved, context)
  const sponsorship = summarizeResolved(sponsored)
  return {
    ...result,
    idempotencyKey: context.idempotencyKey,
    ...(sponsorship === undefined ? {} : { sponsorship }),
  }
}

/**
 * Like {@link submitTransaction}, but returns a {@link SubmissionHandle} as
 * soon as the custodian accepts the intent instead of blocking to a terminal
 * state. For a governed custodian the handle observes the pending
 * intent; for Local it wraps the already-submitted transaction.
 *
 * @param host - The client subset the pipeline runs against.
 * @param request - The transaction, resolved account, and per-call options.
 * @returns A handle over the accepted submission.
 * @throws {@link IntentValidationError} if protocol validation fails.
 * @throws {@link SignerCapabilityError} if the custodian cannot sign the transactor.
 */
export async function submitTransactionAsync(
  host: SubmissionHost,
  request: SubmitRequest,
): Promise<SubmissionHandle> {
  if (host.capture !== undefined) {
    throw new IntentValidationError(
      'An asynchronous submission cannot be captured into a Batch.',
    )
  }
  const { account, resolved, context, sponsored } = await prepareSubmission(
    host,
    request,
  )
  const handle = await account.signer.submitAsync(resolved, {
    ...context,
    async: true,
  })
  const sponsorship = summarizeResolved(sponsored)
  return sponsorship === undefined
    ? handle
    : withHandleSponsorship(handle, sponsorship)
}

/**
 * Report a sponsored write's summary on its handle and on every result the
 * handle gives.
 *
 * @param handle - The custodian's handle.
 * @param sponsorship - The summary.
 * @returns A handle carrying it.
 */
function withHandleSponsorship(
  handle: SubmissionHandle,
  sponsorship: SponsorshipSummary,
): SubmissionHandle {
  const { cancel } = handle
  return {
    kind: handle.kind,
    id: handle.id,
    custodian: handle.custodian,
    sponsorship,
    poll: async () => ({ ...(await handle.poll()), sponsorship }),
    wait: async (timeoutMs) => ({
      ...(await handle.wait(timeoutMs)),
      sponsorship,
    }),
    ...(cancel === undefined
      ? {}
      : { cancel: async () => cancel.call(handle) }),
  }
}

/**
 * Run the shared front half of the pipeline — Validate → Dispatch → Resolve —
 * and assemble the submission context. Both the sync and async entry points
 * diverge only in the final sign+submit step.
 *
 * @param host - The client subset the pipeline runs against.
 * @param request - The transaction, resolved account, and per-call options.
 * @returns The resolved account, the network-resolved transaction, and context.
 * @throws {@link IntentValidationError} if protocol validation fails.
 * @throws {@link SignerCapabilityError} if the custodian cannot sign the transactor.
 */
async function prepareSubmission(
  host: SubmissionHost,
  request: SubmitRequest,
): Promise<{
  account: Account
  resolved: Transaction
  context: SubmissionContext
  sponsored?: ResolvedSponsor
}> {
  const { account } = request
  const { resolved, sponsored } = await resolveTransaction(host, request)

  const idempotencyKey = request.idempotencyKey ?? uuidV7()
  const context: SubmissionContext = {
    account,
    ledger: host.ledger,
    fee: request.fee,
    dryRun: request.dryRun,
    customProperties: request.customProperties,
    idempotencyKey,
    timeoutMs: request.timeoutMs,
    async: request.async,
    autoReleaseQuarantine: request.autoReleaseQuarantine,
    partyRefs: request.partyRefs,
    sponsorCosigner: sponsored?.cosigner,
  }
  return { account, resolved, context, sponsored }
}

/**
 * Add the sponsor fields of a sponsored write, validate it, choose its path,
 * and fill its network fields where the SDK signs it (Local and raw paths; a
 * native custody path lets the custodian own them). A budget's fee limits
 * are checked against the fee, whether or not the sponsor also co-signs; a
 * sponsor's single signature adds nothing to the fee.
 *
 * @param host - The client subset the pipeline runs against.
 * @param request - The transaction, account, and sponsor option.
 * @returns The transaction to sign or hand to the custodian, and how a
 * sponsored write is authorized.
 * @throws {@link IntentValidationError} if protocol validation fails, or the
 * fee breaks the budget's limits.
 * @throws {@link SignerCapabilityError} if the custodian cannot sign the
 * transactor, or a co-signature is needed on a path that cannot carry one.
 */
async function resolveTransaction(
  host: SubmissionHost,
  request: SubmitRequest,
): Promise<{ resolved: Transaction; sponsored?: ResolvedSponsor }> {
  const { account } = request
  const sponsored = await applySponsor(host, request)
  const transaction = withPendingSignature(
    sponsored?.transaction ?? request.transaction,
    sponsored,
  )
  validateProtocol(transaction)
  const path = dispatch(account, transaction.TransactionType, {
    sponsored: sponsored !== undefined,
  })
  const cosigns = sponsored?.cosigner !== undefined
  if (cosigns) {
    assertCosignCarried(path, transaction.TransactionType)
  }
  if (isNativePath(path)) {
    return { resolved: transaction, sponsored }
  }
  // A sponsor's single signature adds nothing to the fee.
  const resolved = await host.ledger.autofill(transaction)
  assertFitsBudget(resolved, sponsored?.budget)
  return { resolved, sponsored }
}

/**
 * Work out a sponsored write's sponsor fields and authorization.
 *
 * @param host - The client subset the pipeline runs against.
 * @param request - The transaction, account, and sponsor option.
 * @returns How it is authorized, or `undefined` for an unsponsored write.
 */
async function applySponsor(
  host: SubmissionHost,
  request: SubmitRequest,
): Promise<ResolvedSponsor | undefined> {
  const { sponsor } = request
  if (sponsor === undefined) {
    return undefined
  }
  return resolveSponsor(host, request.account, {
    transaction: request.transaction,
    sponsor,
  })
}

/**
 * Hold the place of the sponsor's signature on a write it must co-sign (see
 * {@link PENDING_SPONSOR_SIGNATURE}).
 *
 * @param transaction - The sponsored transaction.
 * @param sponsored - How it is authorized.
 * @returns The transaction, with the placeholder when the sponsor co-signs.
 */
function withPendingSignature(
  transaction: Transaction,
  sponsored: ResolvedSponsor | undefined,
): Transaction {
  return sponsored?.cosigner === undefined
    ? transaction
    : { ...transaction, SponsorSignature: { ...PENDING_SPONSOR_SIGNATURE } }
}

/**
 * Refuse a sponsor's co-signature on a path that cannot carry one: only the
 * Local and external signers sign the SDK's own transaction.
 *
 * @param path - The dispatched path.
 * @param transactor - The transaction type, for the error.
 * @throws {@link SignerCapabilityError} on any other path.
 */
function assertCosignCarried(path: SubmissionPath, transactor: string): void {
  if (path !== 'local' && path !== 'external') {
    throw new SignerCapabilityError(
      `The sponsor must co-sign this ${transactor}, which the ${path} path ` +
        'cannot carry. Have the sponsor fund a budget with ' +
        '`sponsorship.create`.',
    )
  }
}

/**
 * Check a fee-sponsored transaction's fee against the budget paying it.
 *
 * @param transaction - The autofilled transaction.
 * @param budget - The budget, when there is one, co-signed or not.
 * @throws {@link IntentValidationError} if the fee breaks the budget's limits.
 */
function assertFitsBudget(
  transaction: Transaction,
  budget: ResolvedSponsor['budget'],
): void {
  // eslint-disable-next-line no-bitwise -- SponsorFlags is a bitmask.
  const feeSponsored = ((transaction.SponsorFlags ?? 0) & SPF_SPONSOR_FEE) !== 0
  if (budget !== undefined && feeSponsored) {
    assertBudgetFee(budget, transaction.Fee ?? '0')
  }
}

/**
 * Run the xrpl protocol validator, re-wrapping its error so callers see one
 * error class.
 *
 * @param transaction - The transaction to validate.
 * @throws {@link IntentValidationError} if validation fails.
 */
export function validateProtocol(transaction: Transaction): void {
  try {
    validate(transaction)
  } catch (error) {
    throw new IntentValidationError(
      error instanceof Error ? error.message : 'Transaction failed validation',
      { cause: error },
    )
  }
}

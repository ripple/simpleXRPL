import type { BatchSigner, Transaction } from 'xrpl'

import type {
  Account,
  AccountRef,
  BatchSignRequest,
  BatchSubmitRequest,
  Custodian,
  CustodianKind,
  IntentObserver,
  OnChainResult,
  SignedEnvelope,
  SignerCapabilities,
  SubmissionContext,
  SubmissionHandle,
  SubmissionResult,
} from '../../domain/index.js'
import {
  AccountNotFoundError,
  CustodyApiError,
  IntentPendingError,
  IntentValidationError,
  SimpleXRPLError,
  XrpldSubmitError,
} from '../../errors.js'
import type { LedgerPort } from '../../ports/index.js'
import {
  assertOnLedgerSuccess,
  engineResultOf,
  isValidatedOnLedger,
} from '../on-ledger-result.js'

import { CustodyApi } from './api.js'
import {
  buildRippleCustodyState,
  resolveFromEnvOptions,
} from './construction.js'
import type {
  RippleCustodyFromEnvOptions,
  RippleCustodyOptions,
  RippleCustodyState,
} from './construction.js'
import { AccountContext } from './discovery/account-context.js'
import { discoverXrplAccounts } from './discovery/account-discovery.js'
import type {
  CustodyListQuarantinedParams,
  CustodyReleaseQuarantineParams,
  CustodyTransfer,
} from './intent-types.js'
import { buildProposeIntentBody } from './mapping/envelope.js'
import { NATIVE_XRPL_TRANSACTORS } from './mapping/xrpl-operations.js'
import { cosignBatchWithManifest } from './submission/batch-cosign.js'
import { assertBatchCanStillLand } from './submission/batch-expiry.js'
import { proposeBatchIntent } from './submission/batch-flow.js'
import { maybeDryRun } from './submission/dry-run.js'
import { createCustodyIntentHandle } from './submission/intent-handle.js'
import { pollIntentUntilExecuted } from './submission/intent-polling.js'
import {
  listQuarantinedTransfers,
  proposeQuarantineRelease,
  resolveQuarantineAccountId,
  runAutoRelease,
} from './submission/quarantine-release.js'
import { signRawTransaction } from './submission/raw-flow.js'
import { pollTransactionOnChain as pollTxOnChain } from './submission/transaction-polling.js'

export type {
  RippleCustodyAuthOptions,
  RippleCustodyFromEnvOptions,
  RippleCustodyOptions,
} from './construction.js'

/**
 * HTTP status Custody returns when an intent with the posted id already exists.
 * The intent id is the caller's idempotency key, so a 409 is the custodian's
 * de-duplication firing on a same-key re-drive — expected, not an error.
 */
const HTTP_CONFLICT = 409

/**
 * Ripple Custody adapter: wraps the Custody REST API v1.
 * Native transactors ({@link NATIVE_XRPL_TRANSACTORS}) submit as a governed
 * `v0_CreateTransactionOrder` intent; everything else falls back to the
 * opt-in raw-signing path (`v0_SignManifest` + `Unsafe`) when
 * `allowRawSigning` is enabled.
 */
export class RippleCustody implements Custodian, IntentObserver {
  /** This custodian wraps the Custody REST API. */
  public readonly kind: CustodianKind = 'ripple-custody'

  /**
   * Low-level typed access to the full Custody v1 API, for endpoints the
   * verticals don't model: `api.call` for reads and plain-body writes, and
   * `api.propose` for governed intents (signed with the intent-author key).
   */
  public readonly api: CustodyApi

  private readonly state: RippleCustodyState

  private constructor(state: RippleCustodyState) {
    this.state = state
    // `state` carries the intentSigner + domain/author the propose surface needs.
    this.api = new CustodyApi(state.client, state)
  }

  /**
   * The Custody domain this custodian is bound to — the tenant two instances
   * collide on, which the client rejects at init.
   *
   * @returns The domain id.
   */
  public get tenantId(): string {
    return this.state.domainId
  }

  /**
   * The Custody domain this custodian operates in: the configured `domainId`,
   * or the one found to hold the primary address.
   *
   * @returns The domain id.
   */
  public get domainId(): string {
    return this.state.domainId
  }

  /**
   * The Ripple Custody version calls are checked against: the instance's own
   * version when detected (e.g. `'1.43.4'`), the pinned `apiVersion`, or
   * `undefined` when neither is available and nothing is blocked.
   *
   * @returns The resolved version, if any.
   */
  public get backendVersion(): string | undefined {
    return this.state.versionGuard.appVersion
  }

  /**
   * The primary account this custodian owns.
   *
   * @returns The primary account reference.
   */
  public get primary(): AccountRef {
    return { address: this.state.primaryAddress }
  }

  /**
   * Authenticate, resolve the intent-author's identity, and discover the
   * domain's XRPL accounts.
   *
   * @param options - Gateway/auth/domain config, the primary account, and
   * optional raw-signing/fee/dry-run/timeout defaults.
   * @returns A ready RippleCustody.
   * @throws {@link CustodyAuthError} if the authenticated user has no access
   * to `options.domainId`.
   * @throws {@link AccountNotFoundError} if `options.primary` was not discovered.
   */
  public static async create(
    options: RippleCustodyOptions,
  ): Promise<RippleCustody> {
    const state = await buildRippleCustodyState(options)
    const custody = new RippleCustody(state)
    const accounts = await custody.listAccounts()
    new AccountContext(accounts).validatePrimary(options.primary)
    return custody
  }

  /**
   * Build a RippleCustody from `RIPPLE_CUSTODY_*` environment variables.
   *
   * @param options - The primary account, optional overrides, and environment source.
   * @returns A ready RippleCustody.
   * @throws {@link SimpleXRPLError} if a required environment variable is missing.
   */
  public static async fromEnv(
    options: RippleCustodyFromEnvOptions,
  ): Promise<RippleCustody> {
    return RippleCustody.create(await resolveFromEnvOptions(options))
  }

  /**
   * Report the native transactor set and whether raw signing is enabled.
   *
   * @returns This custodian's capabilities.
   */
  public capabilities(): SignerCapabilities {
    return {
      nativeOps: NATIVE_XRPL_TRANSACTORS,
      allowRaw: this.state.allowRawSigning,
    }
  }

  /**
   * Discover this domain's XRPL accounts, live — not cached, so
   * `client.refreshAccounts()` sees additions/removals on the next call.
   *
   * @returns The discovered accounts.
   */
  public async listAccounts(): Promise<Account[]> {
    return discoverXrplAccounts(this.state.client, this.state.domainId, this)
  }

  /**
   * Produce a signed, submittable envelope via the raw-signing path
   * (RippleRaw). Only meaningful for a transactor with no native
   * operation — Custody signs and submits native operations atomically as
   * one governed action, so there is no standalone signed envelope for those.
   *
   * @param tx - The fully autofilled transaction to sign.
   * @param ctx - The submission context (source account, dry-run/timeout options).
   * @returns The signed transaction blob and hash.
   * @throws {@link SignerCapabilityError} if `tx`'s transactor is native, or
   * raw signing is disabled.
   */
  public async sign(
    tx: Transaction,
    ctx: SubmissionContext,
  ): Promise<SignedEnvelope> {
    return this.signRaw(tx, ctx)
  }

  /**
   * Submit and block until the transaction reaches a terminal state:
   * native transactors go through the governed
   * `v0_CreateTransactionOrder` intent; everything else through the
   * raw-signing fallback, then the shared `xrpl` client.
   *
   * Re-submitting a native transactor with an idempotency key the custodian has
   * already accepted is transparent: it resolves to the existing intent instead
   * of failing or creating a duplicate. Use this to safely re-drive a call
   * whose result you never saw.
   *
   * @param tx - The fully autofilled transaction to submit.
   * @param ctx - The submission context.
   * @returns The submission result.
   * @throws {@link SignerCapabilityError} if raw signing is required but disabled.
   * @throws {@link IntentPendingError} if the custodian intent doesn't reach a
   * terminal state before the timeout.
   * @throws {@link XrpldSubmitError} on a non-`tesSUCCESS` engine result from
   * the raw path.
   */
  public async submitAndWait(
    tx: Transaction,
    ctx: SubmissionContext,
  ): Promise<SubmissionResult> {
    if (NATIVE_XRPL_TRANSACTORS.has(tx.TransactionType)) {
      return this.submitNative(tx, ctx)
    }
    const envelope = await this.signRaw(tx, ctx)
    const response = await ctx.ledger.submitAndWait(envelope.txBlob)
    const engineResult = engineResultOf(response)
    if (engineResult !== undefined && engineResult !== 'tesSUCCESS') {
      throw new XrpldSubmitError(engineResult, response)
    }
    return {
      source: 'xrpld',
      response,
      intent: undefined,
      txHash: response.result.hash,
    }
  }

  /**
   * Submit and hand back a {@link SubmissionHandle} as soon as Custody has
   * accepted the intent, without blocking on the governance outcome.
   * Best for M-of-N approval flows that may span hours: the caller
   * polls or waits on the handle, or resumes later via `client.intent`.
   *
   * Re-submitting with an already-accepted idempotency key hands back a handle
   * over the existing intent rather than creating a duplicate (the custodian's
   * conflict response is absorbed).
   *
   * @param tx - The fully autofilled transaction to submit.
   * @param ctx - The submission context.
   * @returns A handle over the accepted intent.
   * @throws {@link SimpleXRPLError} if `tx` needs the raw-signing path — async
   * submission there is not yet supported (use `submitAndWait`).
   * @throws {@link SignerCapabilityError} if the custodian cannot sign the transactor.
   */
  public async submitAsync(
    tx: Transaction,
    ctx: SubmissionContext,
  ): Promise<SubmissionHandle> {
    if (!NATIVE_XRPL_TRANSACTORS.has(tx.TransactionType)) {
      throw new SimpleXRPLError(
        `Async submission is not supported for the RippleRaw path (${tx.TransactionType}); use submitAndWait for raw-signed transactors.`,
      )
    }
    const intentId = await this.postNativeIntent(tx, ctx)
    return this.observeIntent(intentId)
  }

  /**
   * Submit a Batch as one governed `v0_CreateTransactionOrder` intent and block
   * until the outer transaction is validated. Custody builds the Batch
   * transaction itself; every inner transaction must be one of the native
   * transactors ({@link NATIVE_XRPL_TRANSACTORS}).
   *
   * A Batch whose inner transactions all belong to the submitting account
   * leaves every sequence number to Custody. When other accounts have inner
   * transactions, the sequence numbers are fixed first and each of those
   * accounts co-signs, after the bytes Custody presents for signing have been
   * checked against the Batch as described.
   *
   * Behaviour observed on pre-release Custody builds (December 2026), which
   * may change before a release:
   * - A Batch that leaves an inner transaction unapplied (the normal result of
   *   `onlyOne` and `untilFailure`, and of a failed `allOrNothing`) lands, but
   *   Custody then counts sequence numbers the ledger never used. The
   *   account's later Custody transactions fail to broadcast until Custody's
   *   count and the ledger agree again.
   * - A Batch co-signed by an account outside Custody that uses an ed25519
   *   key is accepted but never broadcast, and holds the submitter's sequence
   *   numbers the same way. Use secp256k1 keys for such co-signers.
   *
   * @param request - The Batch, its co-signers and the submission context.
   * @returns The outer transaction's result.
   * @throws {@link BatchCosignError} if a co-signer does not sign; the Batch
   * is then not proposed.
   * @throws {@link UnsupportedInVersionError} if the instance has no Batch
   * operation (no official release has one yet).
   * @throws {@link SignerCapabilityError} if an inner transaction has no
   * Custody Batch operation.
   * @throws {@link BatchSigningMismatchError} if Custody asks a co-signer to
   * sign something other than this Batch.
   */
  public async submitBatch(
    request: BatchSubmitRequest,
  ): Promise<SubmissionResult> {
    const { context } = request
    const intentId = await proposeBatchIntent({
      state: this.state,
      request,
      accountId: this.requireAccountId(context.account),
    })
    const { executed, onChain } = await this.awaitOnLedger(
      intentId,
      context,
      true,
    ).catch(async (error: unknown) => {
      if (error instanceof IntentPendingError) {
        // Tell a Batch that is merely slow from one that can never land.
        await assertBatchCanStillLand({
          state: this.state,
          intentId,
          account: context.account.address,
          ledger: context.ledger,
        })
      }
      throw error
    })
    return {
      source: 'custody',
      response: executed,
      intent: undefined,
      intentId,
      txHash: onChain.txHash,
    }
  }

  /**
   * Co-sign a Batch another account submits, for one of this custodian's
   * accounts. Needs `allowRawSigning`: Custody signs the co-signing payload as
   * an opaque manifest its policies cannot inspect.
   *
   * @param request - The autofilled Batch and the account to sign for.
   * @returns The co-signature.
   * @throws {@link SignerCapabilityError} if raw signing is disabled.
   */
  public async signBatch(request: BatchSignRequest): Promise<BatchSigner> {
    return cosignBatchWithManifest({
      state: this.state,
      request,
      accountId: this.requireAccountId(request.account),
    })
  }

  /**
   * Poll the Custody transaction layer until the XRPL transaction linked to
   * `intentId` is confirmed on-chain, then return its outcome — or `undefined`
   * if it isn't confirmed within `timeoutMs`.
   *
   * @param intentId - The intent/order ID to look up.
   * @param timeoutMs - How long to poll (defaults to the custodian's configured
   *   intent timeout).
   * @param ledger - When given, a transaction Custody marks as replaced is
   *   checked against the ledger before it is counted out.
   * @returns The on-chain result once confirmed, or `undefined` on timeout.
   */
  public async pollTransactionOnChain(
    intentId: string,
    timeoutMs?: number,
    ledger?: LedgerPort,
  ): Promise<OnChainResult | undefined> {
    return pollTxOnChain({
      client: this.state.client,
      domainId: this.state.domainId,
      intentId,
      timeoutMs: timeoutMs ?? this.state.defaultTimeoutMs,
      isValidatedOnLedger:
        ledger === undefined
          ? undefined
          : async (txHash): Promise<boolean> =>
              isValidatedOnLedger(ledger, txHash),
    })
  }

  /**
   * Convenience wrapper for `Token.issue`: polls until the transaction is
   * confirmed and returns the MPT issuance ID, or an empty string on timeout.
   *
   * @param intentId - The intent/order ID to look up.
   * @returns The MPT issuance ID, or an empty string on timeout.
   */
  public async pollMptIssuanceId(intentId: string): Promise<string> {
    const result = await this.pollTransactionOnChain(intentId)
    return result?.mptIssuanceId ?? ''
  }

  /**
   * Resume observation of a native intent this custodian previously created,
   * addressed by id — the resume surface behind
   * `client.intent.status` / `client.intent.await`.
   *
   * @param intentId - The client-generated intent id returned at submission.
   * @returns A handle to poll or wait on the intent's outcome.
   */
  public observeIntent(intentId: string): SubmissionHandle {
    return createCustodyIntentHandle({
      client: this.state.client,
      domainId: this.state.domainId,
      custodian: this,
      intentId,
      defaultTimeoutMs: this.state.defaultTimeoutMs,
    })
  }

  /**
   * List the quarantined transfers an account can release — funds it received
   * that Custody holds as unavailable until a release executes. Pass their ids
   * to {@link releaseQuarantinedTransfers}.
   *
   * @param params - The custodied account, by XRPL address (`account`) or
   *   Custody account id (`accountId`).
   * @returns The account's quarantined transfers.
   * @throws {@link AccountNotFoundError} if no account in this domain holds
   *   the address.
   * @throws {@link SimpleXRPLError} unless exactly one of `account` and
   *   `accountId` is given, or if several accounts in this domain hold the
   *   address.
   */
  public async listQuarantinedTransfers(
    params: CustodyListQuarantinedParams,
  ): Promise<CustodyTransfer[]> {
    const accountId = await resolveQuarantineAccountId(
      this.state,
      params,
      'listQuarantinedTransfers',
    )
    return listQuarantinedTransfers(this.api, this.state.domainId, accountId)
  }

  /**
   * Propose releasing quarantined transfers — the manual counterpart to
   * auto-release, and the way to release for the async submission path. The
   * release is a governed intent still subject to the account's approval policy.
   *
   * @param params - The custodied account — by XRPL address (`account`) or
   *   Custody account id (`accountId`) — and the transfer ids to release.
   * @returns The release intent id, for tracking to execution.
   * @throws {@link IntentValidationError} if `transferIds` is empty — Custody
   *   would accept it as a release of nothing.
   * @throws {@link AccountNotFoundError} if no account in this domain holds
   *   the address.
   * @throws {@link SimpleXRPLError} unless exactly one of `account` and
   *   `accountId` is given, or if several accounts in this domain hold the
   *   address.
   */
  public async releaseQuarantinedTransfers(
    params: CustodyReleaseQuarantineParams,
  ): Promise<string> {
    if (params.transferIds.length === 0) {
      throw new IntentValidationError(
        'releaseQuarantinedTransfers needs at least one transfer id; nothing to release',
      )
    }
    const accountId = await resolveQuarantineAccountId(
      this.state,
      params,
      'releaseQuarantinedTransfers',
    )
    return proposeQuarantineRelease(this.api, {
      accountId,
      transferIds: params.transferIds,
    })
  }

  /**
   * Submit a native operation intent and poll it to a terminal state.
   *
   * @param tx - The transaction to map and submit.
   * @param ctx - The submission context.
   * @returns The submission result.
   */
  private async submitNative(
    tx: Transaction,
    ctx: SubmissionContext,
  ): Promise<SubmissionResult> {
    const intentId = await this.postNativeIntent(tx, ctx)
    const { executed, onChain } = await this.awaitOnLedger(intentId, ctx)
    return {
      source: 'custody',
      response: executed,
      intent: undefined,
      intentId,
      txHash: onChain.txHash,
      quarantineReleaseIntentIds: await runAutoRelease({
        state: this.state,
        api: this.api,
        tx,
        ctx,
        transactionId: onChain.transactionId,
      }),
    }
  }

  /**
   * Drive an accepted transaction-order intent to a successful on-ledger
   * transaction: wait for the intent to execute, for Custody to report the
   * transaction on-chain, and for the ledger to confirm `tesSUCCESS`.
   *
   * @param intentId - The intent Custody accepted.
   * @param ctx - The submission context.
   * @param isBatch - Whether the order is a Batch, whose outcome is read from
   * its inner transactions on the ledger and not from Custody's failure tag.
   * @returns The executed intent and the on-chain outcome.
   * @throws {@link IntentPendingError} if the transaction is not confirmed in
   * time.
   * @throws {@link XrpldSubmitError} if it landed with a non-success result.
   */
  private async awaitOnLedger(
    intentId: string,
    ctx: SubmissionContext,
    isBatch = false,
  ): Promise<{ executed: unknown; onChain: OnChainResult }> {
    const pollArgs = {
      client: this.state.client,
      domainId: this.state.domainId,
      intentId,
      timeoutMs: ctx.timeoutMs ?? this.state.defaultTimeoutMs,
    }
    // The intent reaching `Executed` only means Custody submitted the XRPL
    // transaction — a separate, on-chain layer decides whether it actually
    // applied. Stopping here reported a `tec` (on-ledger, fee burned, intent
    // *not* achieved) as success, so drive on to the on-chain outcome.
    const executed = await pollIntentUntilExecuted(pollArgs)
    const onChain = await pollTxOnChain({
      ...pollArgs,
      isValidatedOnLedger: async (txHash) =>
        isValidatedOnLedger(ctx.ledger, txHash),
      outcomeReadFromLedger: isBatch,
    })
    // `undefined` is the indeterminate outcome: the transaction never reached a
    // terminal ledger state within the budget. It may yet confirm, so surface it
    // as pending rather than success — a retry must re-drive the same intent.
    if (onChain === undefined) {
      throw new IntentPendingError(intentId, 'ripple-custody', 'Executed')
    }
    // Custody exposes no raw engine result, so confirm `tesSUCCESS` straight off
    // the ledger by hash. A `tec` on-ledger transaction throws here.
    await assertOnLedgerSuccess({
      ledger: ctx.ledger,
      txHash: onChain.txHash,
      custodian: 'ripple-custody',
      intentId,
    })
    return { executed, onChain }
  }

  /**
   * Build, optionally dry-run, and POST a native `v0_CreateTransactionOrder`
   * intent. Shared by the sync ({@link submitNative}) and async
   * ({@link submitAsync}) paths, which differ only in how they wait afterward.
   *
   * The intent id is derived from the caller's idempotency key, so re-driving a
   * key the custodian has already accepted is safe: Custody answers the second
   * POST with `409 Conflict`, which this treats as "already submitted" and
   * absorbs, returning the existing intent id. The caller's wait/observe then
   * resolves that original intent rather than creating a duplicate — so a retry
   * with the same key can never double-apply. Any other error is re-thrown.
   *
   * @param tx - The transaction to map and submit.
   * @param ctx - The submission context.
   * @returns The client-generated intent id Custody accepted (or already had).
   */
  private async postNativeIntent(
    tx: Transaction,
    ctx: SubmissionContext,
  ): Promise<string> {
    const accountId = this.requireAccountId(ctx.account)
    this.state.versionGuard.assertNativeTransaction(tx.TransactionType)
    const body = await buildProposeIntentBody(this.state.intentSigner, {
      domainId: this.state.domainId,
      authorUserId: this.state.authorUserId,
      accountId,
      ledgerId: ctx.account.ledgerId,
      transaction: tx,
      fee: ctx.fee ?? this.state.defaultFee,
      idempotencyKey: ctx.idempotencyKey,
    })
    await maybeDryRun({
      state: this.state,
      ctx,
      payload: body.request.payload,
      customProperties: body.request.customProperties,
    })
    try {
      await this.state.client.post('/v1/intents', body)
    } catch (error) {
      // A 409 means this idempotency key already created an intent: the
      // de-duplication working as intended, not a failure. Absorb it and fall
      // through to return the existing intent id.
      if (
        !(error instanceof CustodyApiError) ||
        error.status !== HTTP_CONFLICT
      ) {
        throw error
      }
    }
    return body.request.id
  }

  /**
   * Run the raw-signing path, delegating to the raw-flow module.
   *
   * @param tx - The fully autofilled transaction to sign.
   * @param ctx - The submission context.
   * @returns The signed transaction blob and hash.
   * @throws {@link SignerCapabilityError} if `tx`'s transactor is native, or
   * raw signing is disabled.
   */
  private async signRaw(
    tx: Transaction,
    ctx: SubmissionContext,
  ): Promise<SignedEnvelope> {
    return signRawTransaction({
      state: this.state,
      tx,
      ctx,
      accountId: this.requireAccountId(ctx.account),
      maybeDryRun: async (payload, customProperties) =>
        maybeDryRun({ state: this.state, ctx, payload, customProperties }),
    })
  }

  /**
   * Read the resolved account's Custody account UUID.
   *
   * @param account - The resolved source account.
   * @returns The Custody account UUID.
   * @throws {@link AccountNotFoundError} if the account has no Custody id.
   */
  // eslint-disable-next-line class-methods-use-this -- Kept as a method for cohesion with the class it guards.
  private requireAccountId(account: Account): string {
    if (typeof account.custodianRef !== 'string') {
      throw new AccountNotFoundError(account.address)
    }
    return account.custodianRef
  }
}

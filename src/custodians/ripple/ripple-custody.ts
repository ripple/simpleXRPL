import type { BatchSigner, Transaction } from 'xrpl'

import type {
  Account,
  AccountRef,
  BatchSignRequest,
  BatchSubmitRequest,
  ConfidentialBalanceAmounts,
  ConfidentialBalanceRequest,
  ConfidentialOperation,
  ConfidentialPlacement,
  ConfidentialSubmission,
  ConfidentialSubmitRequest,
  Custodian,
  CustodianKind,
  IntentObserver,
  OnChainResult,
  PartyRef,
  ResolvedParty,
  SignedEnvelope,
  SignerCapabilities,
  SubmissionContext,
  SubmissionHandle,
  SubmissionResult,
} from '../../domain/index.js'
import {
  AccountNotFoundError,
  IntentValidationError,
  SimpleXRPLError,
  XrpldSubmitError,
} from '../../errors.js'
import type { LedgerPort } from '../../ports/index.js'
import { engineResultOf, isValidatedOnLedger } from '../on-ledger-result.js'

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
import { resolveCustodyParty } from './discovery/party-lookup.js'
import type {
  CustodyListQuarantinedParams,
  CustodyReleaseQuarantineParams,
  CustodyTransfer,
} from './intent-types.js'
import { NATIVE_XRPL_TRANSACTORS } from './mapping/xrpl-operations.js'
import { awaitIntentOnLedger } from './submission/await-on-ledger.js'
import { cosignBatchWithManifest } from './submission/batch-cosign.js'
import { awaitBatchOnLedger } from './submission/batch-expiry.js'
import { proposeBatchIntent } from './submission/batch-flow.js'
import { readConfidentialBalance } from './submission/confidential-balance.js'
import {
  checkConfidentialOperation,
  provisionConfidentialKey,
  readConfidentialPublicKey,
  submitConfidentialOrder,
} from './submission/confidential-flow.js'
import type { ConfidentialAccount } from './submission/confidential-flow.js'
import { maybeDryRun } from './submission/dry-run.js'
import { createCustodyIntentHandle } from './submission/intent-handle.js'
import { assertLandedParties } from './submission/landed-parties.js'
import {
  listQuarantinedTransfers,
  proposeQuarantineRelease,
  resolveQuarantineAccountId,
  runAutoRelease,
} from './submission/quarantine-release.js'
import { signRawTransaction } from './submission/raw-flow.js'
import { postNativeTransaction } from './submission/transaction-order.js'
import { pollTransactionOnChain as pollTxOnChain } from './submission/transaction-polling.js'

export type {
  RippleCustodyAuthOptions,
  RippleCustodyFromEnvOptions,
  RippleCustodyOptions,
} from './construction.js'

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
    const intentId = await proposeBatchIntent({
      state: this.state,
      request,
      accountId: this.requireAccountId(request.context.account),
      confidentialAccount: (account) => this.confidentialAccount(account),
    })
    const landed = await awaitBatchOnLedger(this.state, intentId, request)
    return {
      source: 'custody',
      response: landed.executed,
      intent: undefined,
      intentId,
      txHash: landed.onChain.txHash,
    }
  }

  /**
   * Carry out a confidential token operation (XLS-96) as one governed
   * `v0_CreateTransactionOrder` intent, and block until its transaction is
   * validated. Custody holds the account's confidential key: it reads the
   * balances, builds the proof and signs, from just the amount and the
   * counterparty.
   *
   * Observed on pre-release Custody builds (December 2026): an operation
   * that carries a proof takes about a minute to land, and one the ledger
   * would reject, such as spending more than the balance, has no confirmed
   * way of being reported.
   *
   * @param request - The operation and the submission context.
   * @returns The result, with the transaction as the ledger recorded it.
   * @throws {@link UnsupportedInVersionError} if the instance has no
   * confidential operations (no official release has them yet).
   * @throws {@link SignerCapabilityError} if the operation sets something
   * Custody's operation cannot carry.
   */
  public async submitConfidential(
    request: ConfidentialSubmitRequest,
  ): Promise<ConfidentialSubmission> {
    return submitConfidentialOrder(
      this.confidentialAccount(request.context.account),
      request,
    )
  }

  /**
   * Refuse a confidential operation this instance cannot take, or that sets
   * something Custody's operation cannot carry, without sending anything.
   * Inside a Batch only a transfer is carried.
   *
   * @param operation - The operation.
   * @param placement - Where the operation is going; on its own when omitted.
   * @throws {@link UnsupportedInVersionError} if the instance has no such
   * operation, or cannot carry it inside a Batch.
   * @throws {@link SignerCapabilityError} if Custody's operation cannot
   * carry one of its settings, or the operation cannot go in a Batch.
   */
  public checkConfidential(
    operation: ConfidentialOperation,
    placement?: ConfidentialPlacement,
  ): void {
    checkConfidentialOperation(this.state, operation, placement)
  }

  /**
   * The public half of the confidential key Custody holds for an account.
   *
   * @param account - One of this custodian's accounts.
   * @returns The key (33 bytes, uppercase hex), or `undefined` if Custody
   * holds none for the account yet.
   * @throws {@link UnsupportedInVersionError} if the instance holds no
   * confidential keys at all (no official release does yet).
   */
  public async confidentialPublicKey(
    account: Account,
  ): Promise<string | undefined> {
    return readConfidentialPublicKey(this.confidentialAccount(account))
  }

  /**
   * Have Custody create a confidential key for an account, through a
   * governed intent, and return its public half. The private half never
   * leaves Custody. An account that already has a key keeps it.
   *
   * @param account - One of this custodian's accounts.
   * @returns The key (33 bytes, uppercase hex).
   * @throws {@link UnsupportedInVersionError} if the instance cannot
   * provision confidential keys (no official release can yet).
   * @throws {@link IntentPendingError} if the intent is still waiting for an
   * approval; call again once it has executed.
   */
  public async provisionConfidentialKey(account: Account): Promise<string> {
    return provisionConfidentialKey(this.confidentialAccount(account))
  }

  /**
   * What a confidential balance of one of this custodian's accounts decrypts
   * to. Custody reports the spendable balance with the account's other
   * balances, where it can trail the ledger by a few seconds, and decrypts
   * the inbox on request.
   *
   * @param request - The account and the token.
   * @returns The amounts in base units. The spendable balance is left out
   * when Custody tracks no confidential balance of the token, and the inbox
   * when the instance does not offer its decryption to this API user.
   * @throws {@link SimpleXRPLError} if the inbox decryption fails, or does
   * not finish within `defaultTimeoutMs`.
   */
  public async readConfidentialBalance(
    request: ConfidentialBalanceRequest,
  ): Promise<ConfidentialBalanceAmounts> {
    return readConfidentialBalance(
      this.confidentialAccount(request.account),
      request.mptIssuanceID,
    )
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
   * Look up one of this domain's accounts or endpoints, named by its Custody
   * id in place of an XRPL address (see `PartyRef`), for a write `account`
   * makes.
   *
   * @param ref - `{ accountId }` or `{ endpointId }`.
   * @param account - The account making the write.
   * @returns The address on that account's ledger, and an endpoint's
   * destination tag.
   * @throws {@link IntentValidationError} if the reference does not exist in
   * this domain, or is not on the account's ledger.
   */
  public async resolveParty(
    ref: PartyRef,
    account: Account,
  ): Promise<ResolvedParty> {
    return resolveCustodyParty(
      { api: this.api, domainId: this.state.domainId, account },
      ref,
    )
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
    const { executed, onChain, landed } = await awaitIntentOnLedger({
      state: this.state,
      intentId,
      ctx,
    })
    // Custody resolved any reference itself when it built the transaction:
    // confirm it landed on the party this write resolved it to.
    assertLandedParties({
      tx,
      landed,
      partyRefs: ctx.partyRefs,
      txHash: onChain.txHash,
    })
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
   * Map a transaction to its native operation and post the intent. Shared by
   * the sync ({@link submitNative}) and async ({@link submitAsync}) paths,
   * which differ only in how they wait afterward.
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
    return postNativeTransaction({ state: this.state, tx, ctx, accountId })
  }

  /**
   * One of this custodian's accounts, as the confidential calls address it.
   *
   * @param account - The account.
   * @returns The account with its Custody id and this custodian's state.
   * @throws {@link AccountNotFoundError} if the account has no Custody id.
   */
  private confidentialAccount(account: Account): ConfidentialAccount {
    return {
      state: this.state,
      api: this.api,
      account,
      accountId: this.requireAccountId(account),
    }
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

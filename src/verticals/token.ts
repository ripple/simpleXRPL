import type { Clawback, MPTokenIssuanceDestroy, Payment } from 'xrpl'

import { toLedgerAmount } from '../amount/index.js'
import { extraStepOptions } from '../confidential/submit.js'
import type { SubmissionResult } from '../domain/index.js'
import { IntentValidationError } from '../errors.js'
import { continueMultiStep } from '../orchestration/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'
import {
  partyRefsOf,
  resolveParty,
  settleDestinationTag,
} from '../pipeline/party.js'

import { convertToConfidential } from './token.confidential.convert.js'
import {
  confidentialIssueKeys,
  enableConfidential,
  registerIssuanceKeys,
} from './token.confidential.issuance.js'
import {
  confidentialClawback,
  confidentialTransfer,
  convertToPublic,
  mergeInbox,
} from './token.confidential.js'
import { retrieveConfidentialBalance } from './token.confidential.reads.js'
import type {
  TokenConfidentialBalanceParams,
  TokenConfidentialBalanceResult,
  TokenConfidentialClawbackIntent,
  TokenConfidentialClawbackParams,
  TokenConfidentialTransferIntent,
  TokenConfidentialTransferParams,
  TokenConvertToConfidentialIntent,
  TokenConvertToConfidentialParams,
  TokenConvertToPublicIntent,
  TokenConvertToPublicParams,
  TokenEnableConfidentialIntent,
  TokenEnableConfidentialParams,
  TokenMergeInboxParams,
} from './token.confidential.types.js'
import {
  buildIssuance,
  extractMptIssuanceId,
  mptIssuanceIdFromLedger,
} from './token.helpers.js'
import { submitTokenAuthorize, submitTokenLock } from './token.holders.js'
import { listTokens, retrieveToken } from './token.reads.js'
import type {
  TokenAuthorizeParams,
  TokenDestroyParams,
  TokenHolderParams,
  TokenIssueIntent,
  TokenIssueParams,
  TokenLockParams,
  TokenClawbackParams,
  TokenListParams,
  TokenListResult,
  TokenRetrieveParams,
  TokenRetrieveResult,
  TokenTransferOptions,
  TokenTransferParams,
  TokenConfidentialWriteOptions,
  TokenWriteOptions,
} from './token.types.js'

/**
 * The Token vertical: the Multi-Purpose Token (MPT) family.
 *
 * DEX offers are not exposed here: the MPT DEX amendment is not yet live
 * on-chain, so MPTs cannot be traded on the order book. XRP/IOU offers belong
 * to the IOU vertical (`client.iou.buyOffer`/`sellOffer`/`cancelOffer`).
 */
export class Token {
  private readonly host: SubmissionHost

  /**
   * Construct the Token vertical.
   *
   * @param host - The client the pipeline runs against.
   */
  public constructor(host: SubmissionHost) {
    this.host = host
  }

  /**
   * Retrieve a single MPT issuance by id (point-in-time), with flags decoded to
   * booleans and XLS-89 metadata decoded. No signer required.
   *
   * @param params - The MPT issuance id to fetch.
   * @returns The issuance id and snapshot (or `undefined` data if absent).
   */
  public async retrieve(
    params: TokenRetrieveParams,
  ): Promise<TokenRetrieveResult> {
    return retrieveToken(this.host, params)
  }

  /**
   * List the MPTs an account holds (default) or issued. No signer required.
   *
   * @param params - The role and account (default: the primary signer's).
   * @returns The token ids and shaped entries, index-aligned.
   */
  public async list(params?: TokenListParams): Promise<TokenListResult> {
    return listTokens(this.host, params)
  }

  /**
   * Create a new MPT issuance.
   *
   * Applies opinionated, overridable defaults so a bare `issue()` yields a
   * usable token: `assetScale` defaults to `2`, and the capability flags
   * default to a fully capable, transferable token — `canLock`, `canEscrow`,
   * `canTrade`, `canTransfer`, and `canClawback` are all enabled, while
   * `requireAuth` is off. Pass any flag explicitly to override it (e.g.
   * `{ flags: { canClawback: false } }`). MPT capability flags are permanent
   * once the issuance exists.
   *
   * `metadata` is required and validated against the XLS-89 standard, so every
   * issuance is discoverable and properly described. Non-compliant metadata
   * throws an {@link IntentValidationError} before submission; call
   * {@link validateTokenMetadata} to check metadata ahead of time. See the
   * standard at
   * https://github.com/XRPLF/XRPL-Standards/tree/master/XLS-0089-multi-purpose-token-metadata-schema
   *
   * @example
   * ```ts
   * await client.token.issue({
   *   metadata: {
   *     ticker: 'TBILL',              // A-Z/0-9, up to 6 chars
   *     name: 'Acme T-Bill Token',
   *     icon: 'https://acme.example/icon.png',
   *     asset_class: 'rwa',           // rwa | memes | wrapped | gaming | defi | other
   *     asset_subclass: 'treasury',   // required when asset_class is 'rwa'
   *     issuer_name: 'Acme Inc',
   *   },
   * })
   * ```
   *
   * With `allowConfidentialBalance: true` the token's holders may keep
   * confidential balances, and `issue` runs a second transaction to register
   * the issuer's (and optionally an auditor's) encryption key. If that second
   * transaction fails, a {@link MultiStepFailureError} carries the created
   * issuance (`committed[0].intent.mptIssuanceId`); register the keys with
   * {@link Token.enableConfidential}.
   *
   * @param params - Issuance settings (metadata required) and flag overrides.
   * @param options - Source account and fee override.
   * @returns The result, with the new `mptIssuanceId` as its intent output.
   */
  public async issue(
    params: TokenIssueParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<TokenIssueIntent>> {
    const account = this.host.resolveAccount(options?.from)
    if (params.allowConfidentialBalance ?? false) {
      refuseSponsor(options, 'Token.issue with allowConfidentialBalance')
    }
    const keys = await confidentialIssueKeys(this.host, account, params)

    const result = await submitTransaction(this.host, {
      transaction: buildIssuance(account.address, params),
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    const mptIssuanceId = await this.issuanceIdOf(result)
    const issued = withIntent(result, { mptIssuanceId })
    if (keys === undefined) {
      return issued
    }
    // The issuance exists now; its keys go on in a second transaction. If
    // that one fails, the error carries this result, with the issuance id,
    // and `enableConfidential` finishes the job.
    const registration = await continueMultiStep([issued], async () =>
      registerIssuanceKeys(this.host, {
        issuer: account,
        mptIssuanceId,
        keys,
        enable: false,
        options: extraStepOptions(options),
      }),
    )
    return withIntent(result, {
      mptIssuanceId,
      confidentialKeysTxHash: registration.txHash,
    })
  }

  /**
   * Opt the calling account in to hold an MPT issuance.
   *
   * @param params - The issuance id.
   * @param options - Source account and fee override.
   * @returns The submission result.
   */
  public async authorize(
    params: TokenAuthorizeParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
    return submitTokenAuthorize(this.host, {
      params,
      unauthorize: false,
      options,
    })
  }

  /**
   * Opt the calling account out of holding an MPT issuance (balance must be 0).
   *
   * @param params - The issuance id.
   * @param options - Source account and fee override.
   * @returns The submission result.
   */
  public async unauthorize(
    params: TokenAuthorizeParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
    return submitTokenAuthorize(this.host, {
      params,
      unauthorize: true,
      options,
    })
  }

  /**
   * Issuer grants a specific holder permission to hold this MPT (allow-listing).
   *
   * @param params - The issuance id and the holder to authorize.
   * @param options - Source account and fee override.
   * @returns The submission result.
   * @throws {@link SignerCapabilityError} if `holder` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   * @throws {@link PartyMismatchError} if the transaction landed on another
   * party than the reference resolved to.
   */
  public async grantHolder(
    params: TokenHolderParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
    return submitTokenAuthorize(this.host, {
      params,
      unauthorize: false,
      options,
    })
  }

  /**
   * Issuer revokes a specific holder's permission to hold this MPT.
   *
   * @param params - The issuance id and the holder to revoke.
   * @param options - Source account and fee override.
   * @returns The submission result.
   * @throws {@link SignerCapabilityError} if `holder` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   * @throws {@link PartyMismatchError} if the transaction landed on another
   * party than the reference resolved to.
   */
  public async revokeHolder(
    params: TokenHolderParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
    return submitTokenAuthorize(this.host, {
      params,
      unauthorize: true,
      options,
    })
  }

  /**
   * Lock an MPT issuance, or a specific holder's balance when `holder` is given.
   *
   * @param params - The issuance id and optional holder.
   * @param options - Source account and fee override.
   * @returns The submission result.
   * @throws {@link SignerCapabilityError} if `holder` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   * @throws {@link PartyMismatchError} if the transaction landed on another
   * party than the reference resolved to.
   */
  public async lock(
    params: TokenLockParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string; locked: boolean }>> {
    return submitTokenLock(this.host, { params, lock: true, options })
  }

  /**
   * Unlock a previously locked MPT issuance or holder balance.
   *
   * @param params - The issuance id and optional holder.
   * @param options - Source account and fee override.
   * @returns The submission result.
   * @throws {@link SignerCapabilityError} if `holder` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   * @throws {@link PartyMismatchError} if the transaction landed on another
   * party than the reference resolved to.
   */
  public async unlock(
    params: TokenLockParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string; locked: boolean }>> {
    return submitTokenLock(this.host, { params, lock: false, options })
  }

  /**
   * Destroy an MPT issuance (only when no tokens are outstanding).
   *
   * @param params - The issuance id.
   * @param options - Source account and fee override.
   * @returns The submission result.
   */
  public async destroy(
    params: TokenDestroyParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
    const account = this.host.resolveAccount(options?.from)
    // The ledger refuses to destroy an issuance that still has tokens in
    // circulation, but it says so as `tecHAS_OBLIGATIONS` — a code that names
    // neither the issuance nor the amount outstanding, and reads as an opaque
    // failure to anyone who has not memorised the tec codes. Check first so the
    // caller is told what is actually holding the destroy up.
    const current = await retrieveToken(this.host, {
      mptIssuanceId: params.mptIssuanceId,
    })
    const outstanding = current.data?.outstandingAmount
    if (outstanding !== undefined && outstanding !== '0') {
      throw new IntentValidationError(
        `MPT issuance ${params.mptIssuanceId} still has ${outstanding} in ` +
          'circulation (base units), so it cannot be destroyed. Have every ' +
          'holder return their balance to the issuer with Token.transfer ' +
          'first, then retry.',
      )
    }
    const tx: MPTokenIssuanceDestroy = {
      TransactionType: 'MPTokenIssuanceDestroy',
      Account: account.address,
      MPTokenIssuanceID: params.mptIssuanceId,
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    return withIntent(result, { mptIssuanceId: params.mptIssuanceId })
  }

  /**
   * Send an MPT amount to another account.
   *
   * @param params - Destination and MPT amount.
   * @param options - Source account, fee override, and quarantine auto-release
   * (see {@link TokenTransferOptions}).
   * @returns The result, echoing the transfer as its intent output.
   * @throws {@link IntentValidationError} if the amount's asset is not an MPT.
   * @throws {@link SignerCapabilityError} if `to` is a Ripple Custody reference
   * and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if the reference does not exist, or
   * `destinationTag` contradicts an endpoint's own.
   * @throws {@link PartyMismatchError} if the transaction landed on another
   * party than the reference resolved to.
   */
  public async transfer(
    params: TokenTransferParams,
    options?: TokenTransferOptions,
  ): Promise<SubmissionResult<{ to: string; amount: string }>> {
    if (params.amount.asset.kind !== 'mpt') {
      throw new IntentValidationError(
        'Token.transfer requires an MPT amount; use xrp.transfer for XRP.',
      )
    }
    const account = this.host.resolveAccount(options?.from)
    const to = await resolveParty(account, params.to, 'to')
    const destinationTag = settleDestinationTag(to, params.destinationTag)
    const tx: Payment = {
      TransactionType: 'Payment',
      Account: account.address,
      Destination: to.address,
      Amount: toLedgerAmount(params.amount),
    }
    if (destinationTag !== undefined) {
      tx.DestinationTag = destinationTag
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
      autoReleaseQuarantine: options?.autoReleaseQuarantine,
      partyRefs: partyRefsOf({ Destination: to }),
    })
    return withIntent(result, { to: to.address, amount: params.amount.value })
  }

  /**
   * Reclaim a holder's MPT balance back to the issuer.
   *
   * Requires the issuance to have been created with `canClawback` (the SDK
   * default). The holder whose balance is reclaimed is named explicitly, and
   * the amount's asset must be an MPT.
   *
   * @param params - The holder and MPT amount to claw back.
   * @param options - Issuer account, fee override, and idempotency key.
   * @returns The result, echoing `{ holder, amount }` as its intent output.
   * @throws {@link IntentValidationError} if the amount's asset is not an MPT.
   * @throws {@link SignerCapabilityError} if `holder` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   * @throws {@link PartyMismatchError} if the transaction landed on another
   * party than the reference resolved to.
   */
  public async clawback(
    params: TokenClawbackParams,
    options?: TokenWriteOptions,
  ): Promise<SubmissionResult<{ holder: string; amount: string }>> {
    const issuer = this.host.resolveAccount(options?.from)
    const amount = toLedgerAmount(params.amount)
    // A non-MPT amount produces a string (XRP) or an issued-currency object;
    // narrow to the MPT shape Clawback requires, and steer IOU callers away.
    if (typeof amount === 'string' || !('mpt_issuance_id' in amount)) {
      throw new IntentValidationError(
        'Token.clawback requires an MPT amount; use iou.clawback for issued currencies.',
      )
    }
    const holder = await resolveParty(issuer, params.holder, 'holder')
    const transaction: Clawback = {
      TransactionType: 'Clawback',
      Account: issuer.address,
      Amount: amount,
      Holder: holder.address,
    }
    const result = await submitTransaction(this.host, {
      transaction,
      account: issuer,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
      partyRefs: partyRefsOf({ Holder: holder }),
    })
    return withIntent(result, {
      holder: holder.address,
      amount: params.amount.value,
    })
  }

  /**
   * Let holders keep confidential balances of an existing token, by
   * registering the issuer's (and optionally an auditor's) encryption key.
   * Runs as the token's issuer. For accounts signed locally, by an external
   * (KMS/HSM) signer, or by Ripple Custody.
   *
   * For a token issued with `allowConfidentialBalance` whose keys are not on
   * the ledger yet, this registers them. For a token issued without it, this
   * also turns confidential balances on, which the ledger accepts only where
   * the DynamicMPT amendment is enabled and the token did not lock the
   * setting, and which a Ripple Custody account cannot do. Either way it is
   * one-way: the keys cannot be replaced and
   * confidential balances cannot be turned off again.
   *
   * @param params - The issuance and the keys (the issuer's defaults to the
   *   confidential key bound to the issuer account).
   * @param options - Issuer account and idempotency key.
   * @returns The submission result, echoing the registered keys.
   * @throws {@link ConfidentialKeyError} if no issuer key is given or bound.
   */
  public async enableConfidential(
    params: TokenEnableConfidentialParams,
    options?: TokenConfidentialWriteOptions,
  ): Promise<SubmissionResult<TokenEnableConfidentialIntent>> {
    refuseSponsor(options, 'Token.enableConfidential')
    return enableConfidential(this.host, params, options)
  }

  /**
   * Move part of the calling account's public balance of a token into its
   * confidential balance. The amount converted is visible on the ledger; the
   * resulting balance is not. For accounts signed locally, by an external
   * (KMS/HSM) signer, or by Ripple Custody.
   *
   * The account's first conversion registers its confidential key on the
   * ledger, and an account can only receive confidential transfers once it
   * has one: convert an amount of `'0'` to opt in without moving anything.
   * For a Ripple Custody account the registration is a conversion of `'0'`
   * of its own, which the SDK submits ahead of a first conversion of an
   * amount; if the conversion then fails, a {@link MultiStepFailureError}
   * carries the registration.
   * Converted funds arrive in the account's inbox; `confidentialTransfer` and
   * `convertToPublic` merge the inbox before spending.
   *
   * The account needs a confidential key (see
   * `account.createConfidentialKey`), must already hold the token, and
   * cannot be the token's issuer.
   *
   * @param params - The MPT amount to convert.
   * @param options - Source account and idempotency key.
   * @returns The submission result.
   * @throws {@link ConfidentialKeyError} if the account has no key bound, or
   *   the bound key is not the one registered on the ledger.
   */
  public async convertToConfidential(
    params: TokenConvertToConfidentialParams,
    options?: TokenConfidentialWriteOptions,
  ): Promise<SubmissionResult<TokenConvertToConfidentialIntent>> {
    refuseSponsor(options, 'Token.convertToConfidential')
    return convertToConfidential(this.host, params, options)
  }

  /**
   * Send a hidden amount of a token from the calling account's confidential
   * balance to another holder. The sender, destination and token stay
   * public; the amount and both balances do not. For accounts signed
   * locally, by an external (KMS/HSM) signer, or by Ripple Custody.
   *
   * The destination must already have a confidential balance (it has called
   * `convertToConfidential` at least once). The amount lands in its inbox.
   *
   * By default (`mergeFirst`) funds waiting in the sender's inbox are merged
   * first, in a separate transaction. If the send then fails, a
   * {@link MultiStepFailureError} carries the merge; nothing is lost and the
   * transfer can simply be retried. For a Ripple Custody account the SDK
   * cannot see whether the inbox is empty, and merges whenever the ledger has
   * an inbox value.
   *
   * Building the proof decrypts the sender's balance, which can take tens of
   * seconds the first time for a token with a large confidential supply. Run
   * one confidential operation at a time per account and token: each changes
   * the balance the next one's proof is bound to.
   *
   * @param params - The destination, the MPT amount, and `mergeFirst`.
   * @param options - Source account and idempotency key.
   * @returns The send's submission result.
   * @throws {@link ConfidentialKeyError} if the account has no key bound, or
   *   the bound key is not the one registered on the ledger.
   */
  public async confidentialTransfer(
    params: TokenConfidentialTransferParams,
    options?: TokenConfidentialWriteOptions,
  ): Promise<SubmissionResult<TokenConfidentialTransferIntent>> {
    refuseSponsor(options, 'Token.confidentialTransfer')
    return confidentialTransfer(this.host, params, options)
  }

  /**
   * Fold the confidential funds the calling account has received (its inbox)
   * into its spendable confidential balance. `confidentialTransfer` and
   * `convertToPublic` do this on their own by default; call it directly to
   * merge on a schedule instead. For accounts signed locally, by an external
   * (KMS/HSM) signer, or by Ripple Custody.
   *
   * A merge changes the balance that proofs are bound to, so do not run it
   * while another confidential operation from the same account is in flight.
   *
   * @param params - The issuance id.
   * @param options - Source account and idempotency key.
   * @returns The submission result.
   */
  public async mergeInbox(
    params: TokenMergeInboxParams,
    options?: TokenConfidentialWriteOptions,
  ): Promise<SubmissionResult<{ mptIssuanceId: string }>> {
    refuseSponsor(options, 'Token.mergeInbox')
    return mergeInbox(this.host, params, options)
  }

  /**
   * Move part of the calling account's confidential balance of a token back
   * into its public balance. The amount converted is visible on the ledger.
   * For accounts signed locally, by an external (KMS/HSM) signer, or by
   * Ripple Custody.
   *
   * By default (`mergeFirst`) funds waiting in the account's inbox are merged
   * first, in a separate transaction; see `confidentialTransfer`.
   *
   * @param params - The MPT amount to convert back, and `mergeFirst`.
   * @param options - Source account and idempotency key.
   * @returns The conversion's submission result.
   * @throws {@link ConfidentialKeyError} if the account has no key bound, or
   *   the bound key is not the one registered on the ledger.
   */
  public async convertToPublic(
    params: TokenConvertToPublicParams,
    options?: TokenConfidentialWriteOptions,
  ): Promise<SubmissionResult<TokenConvertToPublicIntent>> {
    refuseSponsor(options, 'Token.convertToPublic')
    return convertToPublic(this.host, params, options)
  }

  /**
   * Burn a holder's entire confidential balance, as the token's issuer.
   * Unlike `clawback` there is no amount: it is always the whole confidential
   * balance, the tokens leave circulation instead of returning to the issuer,
   * and the holder's public balance is untouched. For accounts signed
   * locally, by an external (KMS/HSM) signer, or by Ripple Custody.
   *
   * By default (`lockHolderFirst`, when the token can be locked) the holder
   * is locked first, in a separate transaction, so the balance cannot change
   * under the clawback. The holder stays locked afterwards; release it with
   * `unlock`.
   *
   * The issuer needs the confidential key matching the issuance's issuer
   * encryption key, bound on this client or held by Ripple Custody: the
   * amount is read by decrypting the issuer's mirror of the holder's balance.
   *
   * @param params - The issuance id, the holder, and `lockHolderFirst`.
   * @param options - Issuer account and idempotency key.
   * @returns The clawback's submission result, with the amount burned.
   * @throws {@link ConfidentialKeyError} if the issuer has no key bound, or
   *   the bound key is not the one registered on the issuance.
   */
  public async confidentialClawback(
    params: TokenConfidentialClawbackParams,
    options?: TokenConfidentialWriteOptions,
  ): Promise<SubmissionResult<TokenConfidentialClawbackIntent>> {
    refuseSponsor(options, 'Token.confidentialClawback')
    return confidentialClawback(this.host, params, options)
  }

  /**
   * Read a holder's confidential balance of a token, decrypted with whichever
   * confidential key bound on this client can read it. No signer required.
   *
   * - The holder's own key reads the spendable balance and the inbox.
   * - The issuer's or the auditor's key reads the total only.
   * - With none of them bound, the amounts are `undefined`; the ciphertexts
   *   are still returned under `raw`, to decrypt somewhere else.
   *
   * Decrypting takes longer the more of the token is held confidentially
   * across all holders.
   *
   * @param params - The issuance id and the holder (default: the primary
   *   signer's account).
   * @returns The balance, or `undefined` data if the account does not hold
   *   the token.
   */
  public async retrieveConfidentialBalance(
    params: TokenConfidentialBalanceParams,
  ): Promise<TokenConfidentialBalanceResult> {
    return retrieveConfidentialBalance(this.host, params)
  }

  /**
   * Find the id of the issuance a submitted `MPTokenIssuanceCreate` made.
   *
   * @param result - The create's submission result.
   * @returns The MPT issuance id, or an empty string when it cannot be read.
   */
  private async issuanceIdOf(result: SubmissionResult): Promise<string> {
    // xrpld path: issuance id is in the tx metadata.
    // custody path: poll the Custody transactions API for ledger confirmation.
    let mptIssuanceId = extractMptIssuanceId(result)
    const pollIssuanceId = this.host.pollMptIssuanceId
    if (
      mptIssuanceId === '' &&
      result.intentId !== undefined &&
      pollIssuanceId !== undefined
    ) {
      mptIssuanceId = await pollIssuanceId(result.intentId)
    }
    // Last resort: the custodian confirmed the tx but returned no issuance id
    // (Ripple Custody omits it for MPT creates) — read it from the on-chain tx
    // metadata by hash, the authoritative source.
    if (mptIssuanceId === '' && result.txHash !== undefined) {
      mptIssuanceId = await mptIssuanceIdFromLedger(
        this.host.ledger,
        result.txHash,
      )
    }
    return mptIssuanceId
  }
}

/**
 * Refuse the `sponsor` option on a confidential operation, which takes none,
 * before anything is sent (the type leaves it out; this catches a caller that
 * passes it anyway).
 *
 * @param options - The caller's options.
 * @param method - The operation, for the error.
 * @throws {@link IntentValidationError} if `sponsor` is set.
 */
function refuseSponsor(options: object | undefined, method: string): void {
  if (
    options !== undefined &&
    'sponsor' in options &&
    options.sponsor !== undefined
  ) {
    throw new IntentValidationError(
      `${method} does not support the \`sponsor\` option yet.`,
    )
  }
}

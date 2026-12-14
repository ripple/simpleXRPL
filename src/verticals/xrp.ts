import type { OfferCancel, Payment } from 'xrpl'

import type {
  AccountSelector,
  FeeIntent,
  Party,
  SubmissionResult,
} from '../domain/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'
import {
  partyRefsOf,
  resolveParty,
  settleDestinationTag,
} from '../pipeline/party.js'
import type { SponsorableOptions } from '../sponsorship/types.js'

import {
  buildOfferCreate,
  priceToLedgerAmount,
  xrpDrops,
} from './iou.helpers.js'
import type { IOUOrderType } from './iou.types.js'

/** Parameters for {@link XRP.transfer}. */
export interface XrpTransferParams {
  /**
   * The recipient: an r-address, or a Ripple Custody account or endpoint by
   * id (`{ accountId }` / `{ endpointId }`), which only a Ripple Custody
   * source account can resolve.
   */
  readonly to: Party

  /** Amount to send, as a decimal string in XRP (e.g. `'10'`, `'0.25'`). */
  readonly amount: string

  /**
   * Destination tag for the payment. A Ripple Custody endpoint's own tag is
   * applied when this is left out; a different value here is refused.
   */
  readonly destinationTag?: number
}

/** Per-call options for {@link XRP.transfer}. */
export interface XrpTransferOptions extends SponsorableOptions {
  /** Source account; defaults to the primary signer's primary account. */
  readonly from?: AccountSelector

  /** Fee override. */
  readonly fee?: FeeIntent

  /**
   * A prior submission's `idempotencyKey` (from its result) so a retry resolves
   * to the same submission instead of duplicating it. How completely this
   * de-duplicates is set by the backend — see the note on the result's
   * `idempotencyKey`. Auto-generated when omitted.
   */
  readonly idempotencyKey?: string
  /**
   * Pre-flight the write through Ripple Custody's dry-run before submitting
   * it; a failed pre-flight throws `DryRunFailedError` and nothing is
   * submitted. Overrides the custodian's `defaultDryRun`. Ripple Custody
   * accounts only: other signers reject `dryRun: true`.
   */
  readonly dryRun?: boolean
  /**
   * After the transfer confirms, propose releasing any of its transfers that
   * Ripple Custody quarantined; the release intent ids come back on the
   * result as `quarantineReleaseIntentIds`. Proposes only — each release
   * still runs the account's approval policy. Overrides the custodian's
   * `defaultAutoReleaseQuarantine`. Ripple Custody accounts only: other
   * signers ignore it.
   */
  readonly autoReleaseQuarantine?: boolean
}

/** Output attached to an {@link XRP.transfer} result. */
export interface XrpTransferIntent {
  /** Destination r-address. */
  readonly to: string

  /** Amount sent, in XRP. */
  readonly amount: string
}

/**
 * Source account and fee overrides shared by the XRP offer operations. The
 * resolved account signs the `OfferCreate`/`OfferCancel`.
 */
export interface XrpWriteOptions extends SponsorableOptions {
  /** Source account; defaults to the primary signer's primary account. */
  readonly from?: AccountSelector

  /** Fee override. */
  readonly fee?: FeeIntent

  /**
   * A prior submission's `idempotencyKey` (from its result) so a retry resolves
   * to the same submission instead of duplicating it. How completely this
   * de-duplicates is set by the backend — see the note on the result's
   * `idempotencyKey`. Auto-generated when omitted.
   */
  readonly idempotencyKey?: string
  /**
   * Pre-flight the write through Ripple Custody's dry-run before submitting
   * it; a failed pre-flight throws `DryRunFailedError` and nothing is
   * submitted. Overrides the custodian's `defaultDryRun`. Ripple Custody
   * accounts only: other signers reject `dryRun: true`.
   */
  readonly dryRun?: boolean
}

/**
 * How an XRP offer is priced: the counter-asset paid ({@link XRP.buyOffer}) or
 * received ({@link XRP.sellOffer}) for the XRP. It is an MPT or another IOU —
 * never XRP, since an XRP-for-XRP offer is meaningless.
 */
export type XrpOfferPrice =
  | { readonly mptIssuanceId: string; readonly amount: string }
  | {
      readonly ticker: string
      readonly issuer: string
      readonly amount: string
    }

/** Parameters for {@link XRP.buyOffer} and {@link XRP.sellOffer}. */
export interface XrpOfferParams {
  /** The amount of XRP to buy or sell, as a decimal string. */
  readonly amount: string
  /** The order type. */
  readonly orderType: IOUOrderType
  /**
   * What's offered in payment ({@link XRP.buyOffer}) or wanted in return
   * ({@link XRP.sellOffer}) — an MPT or another IOU.
   */
  readonly price: XrpOfferPrice
  /**
   * Restrict the offer to a permissioned domain. Omit for the open DEX. When
   * set, the offer defaults to hybrid (also crosses the open DEX) unless
   * `hybrid` is explicitly `false`.
   *
   * @defaultValue Unset — the offer works the open DEX only.
   */
  readonly domainID?: string
  /**
   * Whether a domain-scoped offer also works the open DEX (hybrid). Only
   * meaningful together with `domainID`.
   *
   * @defaultValue `true` when `domainID` is set (otherwise not applicable).
   */
  readonly hybrid?: boolean
  /** A prior offer sequence to replace. */
  readonly offerSequence?: number
}

/** Parameters for {@link XRP.cancelOffer}. */
export interface XrpCancelOfferParams {
  /** The sequence number of the offer to cancel. */
  readonly offerSequence: number
}

/**
 * The XRP helper vertical: native-XRP value transfers.
 */
export class XRP {
  private readonly host: SubmissionHost

  /**
   * Construct the XRP vertical.
   *
   * @param host - The client the pipeline runs against.
   */
  public constructor(host: SubmissionHost) {
    this.host = host
  }

  /**
   * Send XRP from one account to another (a `Payment`).
   *
   * @param params - Destination, amount (XRP) and optional destination tag.
   * @param options - Source account, fee override, and quarantine auto-release
   * (see {@link XrpTransferOptions}).
   * @returns The submission result, with `{ to, amount }` as the intent
   * output; `to` is the address the payment went to.
   * @throws {@link SignerCapabilityError} if `to` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if the reference does not exist, or
   * `destinationTag` contradicts an endpoint's own.
   * @throws {@link PartyMismatchError} if the payment landed on another party
   * than the reference resolved to.
   */
  public async transfer(
    params: XrpTransferParams,
    options?: XrpTransferOptions,
  ): Promise<SubmissionResult<XrpTransferIntent>> {
    const account = this.host.resolveAccount(options?.from)
    const to = await resolveParty(account, params.to, 'to')
    const destinationTag = settleDestinationTag(to, params.destinationTag)
    const transaction: Payment = {
      TransactionType: 'Payment',
      Account: account.address,
      Destination: to.address,
      Amount: xrpDrops(params.amount, 'amount'),
    }
    if (destinationTag !== undefined) {
      transaction.DestinationTag = destinationTag
    }
    const result = await submitTransaction(this.host, {
      transaction,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
      autoReleaseQuarantine: options?.autoReleaseQuarantine,
      partyRefs: partyRefsOf({ Destination: to }),
    })
    return withIntent(result, { to: to.address, amount: params.amount })
  }

  /**
   * Place an order on the DEX to acquire XRP.
   *
   * @param params - The amount of XRP to buy, order type, and price offered.
   * @param options - Source account, fee override, and idempotency key (see
   * {@link XrpWriteOptions}).
   * @returns The submission result.
   * @throws {@link IntentValidationError} if `params.price` is MPT-denominated.
   */
  public async buyOffer(
    params: XrpOfferParams,
    options?: XrpWriteOptions,
  ): Promise<SubmissionResult<undefined>> {
    return this.placeOffer(params, false, options)
  }

  /**
   * Place an order on the DEX to sell XRP.
   *
   * @param params - The amount of XRP to sell, order type, and price wanted.
   * @param options - Source account, fee override, and idempotency key (see
   * {@link XrpWriteOptions}).
   * @returns The submission result.
   * @throws {@link IntentValidationError} if `params.price` is MPT-denominated.
   */
  public async sellOffer(
    params: XrpOfferParams,
    options?: XrpWriteOptions,
  ): Promise<SubmissionResult<undefined>> {
    return this.placeOffer(params, true, options)
  }

  /**
   * Cancel a standing offer placed by the acting account.
   *
   * @param params - The sequence number of the offer to cancel.
   * @param options - Source account, fee override, and idempotency key (see
   * {@link XrpWriteOptions}).
   * @returns The submission result, with `{ offerSequence }` as the intent
   * output.
   */
  public async cancelOffer(
    params: XrpCancelOfferParams,
    options?: XrpWriteOptions,
  ): Promise<SubmissionResult<{ offerSequence: number }>> {
    const account = this.host.resolveAccount(options?.from)
    const transaction: OfferCancel = {
      TransactionType: 'OfferCancel',
      Account: account.address,
      OfferSequence: params.offerSequence,
    }
    const result = await submitTransaction(this.host, {
      transaction,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    return withIntent(result, { offerSequence: params.offerSequence })
  }

  /**
   * Build and submit an `OfferCreate` trading XRP against a counter-asset, on
   * the given side. XRP is the base asset; `params.price` is the other side.
   *
   * @param params - The XRP amount, order type, price, and domain options.
   * @param sell - Whether this is a sell offer (offering XRP for the price).
   * @param options - Source account, fee override, and idempotency key (see
   * {@link XrpWriteOptions}).
   * @returns The submission result.
   */
  private async placeOffer(
    params: XrpOfferParams,
    sell: boolean,
    options?: XrpWriteOptions,
  ): Promise<SubmissionResult<undefined>> {
    const account = this.host.resolveAccount(options?.from)
    const xrp = xrpDrops(params.amount, 'amount')
    const price = priceToLedgerAmount(params.price)
    const transaction = buildOfferCreate({
      account: account.address,
      takerGets: sell ? xrp : price,
      takerPays: sell ? price : xrp,
      orderType: params.orderType,
      sell,
      domainID: params.domainID,
      hybrid: params.hybrid,
      offerSequence: params.offerSequence,
    })
    const result = await submitTransaction(this.host, {
      transaction,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    return withIntent(result, undefined)
  }
}

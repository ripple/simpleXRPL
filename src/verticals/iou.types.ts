import type {
  AccountSelector,
  FeeIntent,
  Party,
  ReadAccount,
} from '../domain/index.js'
import type { SponsorableOptions } from '../sponsorship/types.js'

/**
 * Identifies which IOU an operation targets. Every IOU write except
 * {@link IOU.cancelOffer} names its currency; the issuer is the acting account
 * (see {@link IOUWriteOptions.from}).
 */
export interface IOURef {
  /**
   * The currency code: a 3-character ISO-4217-style code or a 40-character
   * hex code. Any other code (e.g. a 5-character ticker) is auto-encoded to
   * the 40-character hex form.
   */
  readonly ticker: string
}

/**
 * Source account and fee overrides shared by the IOU write operations. The
 * resolved account is the IOU's issuer — it signs, and its address is the
 * currency issuer.
 */
export interface IOUWriteOptions extends SponsorableOptions {
  /** Issuer account; defaults to the primary signer's primary account. */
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

/** Per-call options for {@link IOU.transfer}. */
export interface IOUTransferOptions extends IOUWriteOptions {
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

/** Per-call options for {@link IOU.issue}. */
export interface IOUIssueOptions extends IOUWriteOptions {
  /**
   * After the distribution payment confirms, propose releasing it if Ripple
   * Custody quarantined it (as it can when the holder is custodied too); the
   * release intent ids come back on the result as
   * `quarantineReleaseIntentIds`. Proposes only — each release still runs the
   * account's approval policy. Overrides the custodian's
   * `defaultAutoReleaseQuarantine`. Only applies when `amount` is given, and
   * to Ripple Custody accounts: other signers ignore it.
   */
  readonly autoReleaseQuarantine?: boolean
}

/** Parameters for {@link IOU.issue}. */
export interface IOUIssueParams {
  /**
   * The currency code: a 3-character ISO-4217-style code or a 40-character
   * hex code. Any other code (e.g. a 5-character ticker) is auto-encoded to
   * the 40-character hex form.
   */
  readonly ticker: string
  /**
   * The hot-wallet (holder) r-address that extends trust to the issuer — a
   * client-owned account on any connector. When set, the issuer and holder are
   * resolved from the client's signers (so either can be custody-held), with
   * the issuer taken from {@link IOUWriteOptions.from} (default: the primary
   * signer). When omitted, both are bootstrapped from the `XRPL_ISSUER_SEED` /
   * `XRPL_HOT_WALLET_SEED` environment seeds (the local dev flow).
   */
  readonly holder?: string
  /**
   * How much of the new IOU the issuer distributes to the hot wallet as the
   * final step, so one call ends with value in circulation. Omit to set the
   * trust line up only and distribute later via {@link IOU.transfer} (e.g.
   * issuing in tranches). A positive decimal string.
   */
  readonly amount?: string
}

/** Output attached to an {@link IOU.issue} result. */
export interface IOUIssueIntent {
  /** Currency code and issuer of the new IOU, e.g. `USD.rIssuer...`. */
  readonly iouID: string
  /**
   * The amount distributed to the hot wallet, or `undefined` when the issuance
   * only set the trust line up.
   */
  readonly amount?: string
}

/** Parameters for {@link IOU.authorize}. */
export interface IOUAuthorizeParams extends IOURef {
  /**
   * The holder being authorized: an r-address, or a Ripple Custody account or
   * endpoint by id (`{ accountId }` / `{ endpointId }`).
   */
  readonly holder: Party
}

/** Output attached to an {@link IOU.authorize} result. */
export interface IOUAuthorizeIntent {
  /** The holder's r-address that was authorized. */
  readonly holder: string
}

/** Parameters for {@link IOU.lock} and {@link IOU.unlock}. */
export interface IOULockParams extends IOURef {
  /**
   * The holder whose trust line is (un)locked: an r-address, or a Ripple
   * Custody account or endpoint by id.
   */
  readonly holder: Party
}

/** Output attached to an {@link IOU.lock} or {@link IOU.unlock} result. */
export interface IOULockIntent {
  /** The holder's r-address whose trust line was (un)locked. */
  readonly holder: string
}

/** Parameters for {@link IOU.clawback}. */
export interface IOUClawbackParams extends IOURef {
  /**
   * The holder to claw the currency back from: an r-address, or a Ripple
   * Custody account or endpoint by id.
   */
  readonly holder: Party
  /** The amount to claw back, as a decimal string. */
  readonly amount: string
}

/** Output attached to an {@link IOU.clawback} result. */
export interface IOUClawbackIntent {
  /** The holder's r-address clawed back from. */
  readonly holder: string
  /** The amount clawed back. */
  readonly amount: string
}

/** Parameters for {@link IOU.transfer}. */
export interface IOUTransferParams extends IOURef {
  /**
   * The recipient: an r-address, or a Ripple Custody account or endpoint by
   * id (`{ accountId }` / `{ endpointId }`), which only a Ripple Custody
   * source account can resolve.
   */
  readonly to: Party
  /**
   * Destination tag for the payment. A Ripple Custody endpoint's own tag is
   * applied when this is left out; a different value here is refused.
   */
  readonly destinationTag?: number
  /**
   * The amount to send, as a decimal string (e.g. `'10'`, `'0.25'`).
   *
   * A string, not a `number`, because that is what the ledger carries: an IOU
   * `value` is a string on the wire, and the XRPL IOU format spans a range no
   * IEEE754 double can address exactly. A computed `number` silently arrives
   * with artifacts — `0.1 + 0.2` becomes `0.30000000000000004`, 17 significant
   * digits against the IOU limit — so amounts are kept in decimal end to end.
   */
  readonly amount: string
}

/** Output attached to an {@link IOU.transfer} result. */
export interface IOUTransferIntent {
  /** Destination r-address. */
  readonly to: string
  /** Amount sent. */
  readonly amount: string
}

/** How a DEX offer is priced. */
export type IOUOfferPrice =
  | { readonly currency: 'XRP'; readonly amount: string }
  | { readonly mptIssuanceId: string; readonly amount: string }
  | {
      readonly ticker: string
      readonly issuer: string
      readonly amount: string
    }

/**
 * How an offer is worked, per the API mapping's `token.buysell types` tab:
 * `limit` places the order untouched; `market` fills immediately or cancels;
 * `fok` fills completely or cancels; `passive` never crosses a matching offer.
 */
export type IOUOrderType = 'limit' | 'market' | 'fok' | 'passive'

/** Parameters for {@link IOU.buyOffer} and {@link IOU.sellOffer}. */
export interface IOUOfferParams extends IOURef {
  /** The number of units of this IOU to buy or sell, as a decimal string. */
  readonly amount: string
  /** The order type. */
  readonly orderType: IOUOrderType
  /**
   * What's offered in payment ({@link IOU.buyOffer}) or wanted in return
   * ({@link IOU.sellOffer}) — XRP, an MPT, or another IOU.
   */
  readonly price: IOUOfferPrice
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

/** Parameters for {@link IOU.cancelOffer}. */
export interface IOUCancelOfferParams {
  /** The sequence number of the offer to cancel. */
  readonly offerSequence: number
}

/** Which side of a trust line the query is from. Defaults to `holder`. */
export type IOURole = 'holder' | 'issuer'

/** A shaped trust line (from `account_lines`), the point-in-time IOU state. */
export interface IOUTrustLine {
  /** The currency ticker (hex codes decoded to ASCII where printable). */
  readonly currency: string
  /** The counterparty r-address (the issuer, when querying as `holder`). */
  readonly peer: string
  /** The trust-line balance, from the queried account's perspective. */
  readonly balance: string
  /** The queried account's trust limit. */
  readonly limit: string
  /** The counterparty's trust limit. */
  readonly limitPeer: string
  /** Whether rippling is disabled on this line (`no_ripple`). */
  readonly noRipple: boolean
  /** Whether the queried account has frozen this line. */
  readonly frozen: boolean
  /** Whether the line is authorized (issuer authorized the holder). */
  readonly authorized: boolean
  /**
   * The account holding the reserve for the queried account's side of the
   * line, or `null` when that side carries its own.
   */
  readonly sponsor: string | null
  /** The sponsor of the line's low side, as the ledger stores it. */
  readonly lowSponsor: string | null
  /** The sponsor of the line's high side, as the ledger stores it. */
  readonly highSponsor: string | null
}

/** Parameters for {@link IOU.retrieve}. */
export interface IOURetrieveParams extends IOURef {
  /** The IOU issuer's r-address. */
  readonly issuer: string
  /**
   * The holder account to read from.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** Result of {@link IOU.retrieve}. */
export interface IOURetrieveResult {
  /** Currency code and issuer, e.g. `USD.rIssuer...` — pass to write operations. */
  readonly iouID: string
  /** The point-in-time trust-line snapshot, or `undefined` if no line exists. */
  readonly data: IOUTrustLine | undefined
}

/** Parameters for {@link IOU.list}. */
export interface IOUListParams {
  /**
   * Query as `holder` or `issuer`.
   *
   * @defaultValue `'holder'`
   */
  readonly role?: IOURole
  /**
   * The account whose trust lines to list.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
}

/** Result of {@link IOU.list}: `ious[i]` corresponds to `data[i]`. */
export interface IOUListResult {
  /** The `iouID` of each line, composable into the write operations. */
  readonly ious: readonly string[]
  /** The shaped trust lines. */
  readonly data: readonly IOUTrustLine[]
}

/** Parameters for {@link IOU.listOffers}. */
export interface IOUListOffersParams extends IOURef {
  /** The IOU issuer's r-address. */
  readonly issuer: string
}

import type {
  AccountSelector,
  FeeIntent,
  ReadAccount,
  SubmissionResult,
} from '../domain/index.js'

/**
 * Have another account pay for a write: its transaction fee, the reserve of
 * the ledger entry it creates for the calling account, or both.
 *
 * The sponsor authorizes the write one of two ways, and the SDK picks:
 *
 * - **A budget.** When the sponsor has funded one for the calling account
 *   (`client.sponsorship.create`), the fee and reserve come out of it and
 *   no signature from the sponsor is needed. Once a budget exists it always
 *   governs: a write it cannot cover fails rather than falling back to the
 *   sponsor's balance, so the SDK checks it first.
 * - **A co-signature.** With no budget (or one that requires the sponsor's
 *   signature), the sponsor signs the transaction too. Both accounts must
 *   then be held by local or external (KMS/HSM) signers on this client.
 *   Ripple Custody never co-signs, so a write by or for a Ripple Custody
 *   account needs a budget.
 */
export interface SponsorOption {
  /**
   * The sponsor: an XRPL r-address, or the Ripple Custody `accountId` of one
   * of the client's accounts. It must not be the account making the write.
   */
  readonly account: ReadAccount

  /**
   * Whether the sponsor pays the transaction fee.
   *
   * @defaultValue `true`
   */
  readonly fee?: boolean

  /**
   * Whether the sponsor holds the reserve of the ledger entry the write
   * creates for the calling account (a trust line, an MPToken, a
   * credential...). Offers, tickets and permissioned domains cannot be
   * reserve-sponsored, and setting it on those throws.
   *
   * @defaultValue `true` for writes that create an entry the calling account
   *   owns, `false` otherwise.
   */
  readonly reserve?: boolean
}

/** The per-call option every sponsorable write takes. */
export interface SponsorableOptions {
  /** Have another account pay this write's fee and reserve. */
  readonly sponsor?: SponsorOption
}

/**
 * A pre-funded sponsorship budget between a sponsor and a sponsee: the
 * `Sponsorship` ledger entry.
 */
export interface SponsorshipData {
  /** The entry's ledger index. */
  readonly sponsorshipID: string
  /** The account that funded the budget and owns the entry. */
  readonly sponsor: string
  /** The account the budget pays for. */
  readonly sponsee: string
  /** The fee budget left, in XRP; `null` when it has none. */
  readonly feeBudget: string | null
  /** The most one transaction may draw for its fee, in drops; `null` when uncapped. */
  readonly maxFeeDrops: string | null
  /**
   * How many more ledger entries the sponsor will hold the reserve for. An
   * allowance, not a live count: it goes down when a sponsored entry is
   * created and does not come back when the entry is deleted.
   */
  readonly reserveCount: number
  /** Whether each fee draw also needs the sponsor's signature. */
  readonly requireSignForFee: boolean
  /** Whether each reserve draw also needs the sponsor's signature. */
  readonly requireSignForReserve: boolean
}

/** Parameters for `Sponsorship.create`. */
export interface SponsorshipCreateParams {
  /** The account the budget pays for. */
  readonly sponsee: string
  /** XRP moved off the sponsor's balance into the fee budget now. */
  readonly feeBudget?: string
  /** The most one transaction may draw for its fee, in drops. */
  readonly maxFeeDrops?: string
  /** How many ledger entries the sponsor will hold the reserve for. */
  readonly reserveCount?: number
  /** Require the sponsor's signature on each fee draw anyway. */
  readonly requireSignForFee?: boolean
  /** Require the sponsor's signature on each reserve draw anyway. */
  readonly requireSignForReserve?: boolean
}

/** Parameters for `Sponsorship.update`. Omitted fields are left as they are. */
export interface SponsorshipUpdateParams {
  /** The account the budget pays for. */
  readonly sponsee: string
  /** XRP to add to the fee budget; negative takes it back. */
  readonly feeBudgetDelta?: string
  /** The new per-transaction fee cap, in drops; `'0'` removes the cap. */
  readonly maxFeeDrops?: string
  /** Entries to add to the reserve allowance; negative takes them back. */
  readonly reserveCountDelta?: number
  /** Set (`true`) or clear (`false`) the fee signature requirement. */
  readonly requireSignForFee?: boolean
  /** Set (`true`) or clear (`false`) the reserve signature requirement. */
  readonly requireSignForReserve?: boolean
}

/** Parameters for `Sponsorship.delete`. */
export interface SponsorshipDeleteParams {
  /** The sponsee, when the calling account is the sponsor. */
  readonly sponsee?: string
  /** The sponsor, when the calling account is the sponsee. */
  readonly sponsor?: string
}

/** Parameters for `Sponsorship.transfer`. */
export interface SponsorshipTransferParams {
  /** The account taking on the reserve. */
  readonly sponsor: string
  /**
   * The ledger entry to move, by index. Omit to move the calling account's
   * own base reserve.
   */
  readonly objectID?: string
  /**
   * Have the new sponsor pay this transaction's fee as well. An account that
   * holds no XRP of its own, such as one created with
   * `account.activate({ sponsored: true })`, can only move its reserve this
   * way.
   *
   * @defaultValue `false`
   */
  readonly sponsorPaysFee?: boolean
}

/** Parameters for `Sponsorship.end`. */
export interface SponsorshipEndParams {
  /** The sponsored ledger entry, by index. Omit for an account's base reserve. */
  readonly objectID?: string
  /**
   * The sponsored account, when the calling account is the sponsor. Omit
   * when the sponsee ends its own sponsorship.
   */
  readonly sponsee?: string
  /**
   * When the owner cannot carry the reserve itself, have the sponsor pay it
   * the difference and end the sponsorship in one all-or-nothing Batch. The
   * sponsor does not get that XRP back. Only for the sponsor (with
   * `sponsee`), and only on a local or external (KMS/HSM) signer. Without it,
   * a shortfall is an error that states the amount.
   *
   * @defaultValue `false`
   */
  readonly fundShortfall?: boolean
}

/** Parameters for `Sponsorship.retrieve`. */
export interface SponsorshipRetrieveParams {
  /** The sponsee. */
  readonly sponsee: string
  /**
   * The sponsor.
   *
   * @defaultValue The primary signer's account.
   */
  readonly sponsor?: ReadAccount
}

/** Result of `Sponsorship.retrieve`. */
export interface SponsorshipRetrieveResult {
  /** The budget's ledger index, or `undefined` when there is none. */
  readonly sponsorshipID: string | undefined
  /** The budget, or `undefined` when there is none. */
  readonly data: SponsorshipData | undefined
}

/** Which side of a budget an account is on. */
export type SponsorshipRole = 'sponsor' | 'sponsee'

/** Parameters for `Sponsorship.list`. */
export interface SponsorshipListParams {
  /**
   * The account whose budgets to list.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount
  /**
   * Keep the budgets where the account is on this side.
   *
   * @defaultValue `'sponsor'`
   */
  readonly role?: SponsorshipRole
}

/** Result of `Sponsorship.list`. */
export interface SponsorshipListResult {
  /** The budgets' ledger indexes, in the order of `data`. */
  readonly sponsorships: string[]
  /** The budgets. */
  readonly data: SponsorshipData[]
}

/** What a `Sponsorship` budget write names. */
export interface SponsorshipIntent {
  /**
   * The budget's ledger index. `undefined` only when a new budget could not be
   * read back from the ledger after it landed.
   */
  readonly sponsorshipID: string | undefined
}

/** Per-call options for `Sponsorship.transfer` and `Sponsorship.end`. */
export interface SponsorshipTransferOptions {
  /** The account making the write; defaults to the primary signer's account. */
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
 * Per-call options for the budget writes (`create`, `update`, `delete`). The
 * `sponsor` option has another account pay the write's fee; a budget's own
 * reserve is always its sponsor's.
 */
export interface SponsorshipWriteOptions
  extends SponsorshipTransferOptions, SponsorableOptions {}

/** What `Sponsorship.transfer` moved. */
export interface SponsorshipTransferIntent {
  /** The entry moved, or `undefined` for the account's own base reserve. */
  readonly objectID: string | undefined
  /** The account now holding the reserve. */
  readonly sponsor: string
}

/** What `Sponsorship.end` ended. */
export interface SponsorshipEndIntent {
  /** The entry, or `undefined` for an account's base reserve. */
  readonly objectID: string | undefined
  /** The account that carries the reserve again. */
  readonly sponsee: string
  /**
   * The XRP the sponsor paid the owner to carry the reserve, when
   * `fundShortfall` paid one; absent otherwise.
   */
  readonly funded?: string
}

/** The result of a `Sponsorship` budget write. */
export type SponsorshipResult = SubmissionResult<SponsorshipIntent>

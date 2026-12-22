import type {
  AccountSelector,
  ReadAccount,
  SubmissionResult,
} from '../domain/index.js'
import type { SponsorOption } from '../sponsorship/types.js'
import type {
  AccountVertical,
  Credential,
  Domain,
  IOU,
  Token,
  XRP,
} from '../verticals/index.js'

/**
 * How a Batch treats its inner transactions when some of them fail.
 *
 * - `allOrNothing`: every inner transaction must succeed, or none is applied.
 * - `onlyOne`: the first inner transaction to succeed is the only one applied.
 * - `untilFailure`: inner transactions apply in order until the first failure.
 * - `independent`: every inner transaction is attempted regardless of the rest.
 */
export type BatchMode =
  'allOrNothing' | 'onlyOne' | 'untilFailure' | 'independent'

/**
 * One operation queued for a Batch, made by calling a write method on the
 * {@link BatchBuilder}. It is inert: nothing is signed or submitted until the
 * whole array is passed back to `batch.submit`.
 */
export interface BatchOperation {
  /** The method that made it, e.g. `token.transfer` (used in error messages). */
  readonly label: string
}

/**
 * The options a batched operation takes. Fees, dry-runs and idempotency
 * belong to the Batch as a whole, so a write method's other options are not
 * offered here.
 */
export interface BatchOperationOptions {
  /** The account this operation acts as; defaults to the Batch's `from`. */
  readonly from?: AccountSelector

  /**
   * Have another account hold the reserve of the entry this operation creates
   * (a trust line, an MPToken...). Inside a Batch the submitter pays every
   * fee, so a sponsor covers the reserve only: `fee: true` is refused, and so
   * is a sponsor on an operation that creates nothing, or on a confidential
   * one (those can only have their fee sponsored).
   *
   * A sponsor with a budget for the operation's account draws on it. Without
   * one, the sponsor signs the Batch, so it must be one of this client's
   * accounts on a signer that can co-sign a Batch; a sponsor that is the
   * Batch's `from` account signs it anyway. A Batch submitted by Ripple
   * Custody takes budget-backed sponsors only. Operations that together draw
   * more reserves from one budget than it has left are refused.
   *
   * The Batch's result has no `sponsorship` summary: the sponsor fields are
   * on each inner transaction, as `batch.retrieve` reads them back.
   */
  readonly sponsor?: SponsorOption
}

/** A vertical write method, re-typed to queue the operation instead. */
type QueuedMethod<Method> = Method extends (
  params: infer Params,
  options?: never,
) => Promise<SubmissionResult>
  ? (params: Params, options?: BatchOperationOptions) => BatchOperation
  : never

/** The batchable write methods of one vertical. */
export type BatchView<Vertical, Methods extends keyof Vertical> = {
  readonly [Method in Methods]: QueuedMethod<Vertical[Method]>
}

/**
 * The write methods that can go in a Batch, grouped by vertical. Each takes the
 * same parameters and options as the method on the client and validates them
 * the same way, but returns a {@link BatchOperation} instead of submitting.
 *
 * A method is here when it builds exactly one transaction and its output does
 * not depend on the ledger's response. Multi-transaction methods (`iou.issue`,
 * `iou.lock`, `account.activate`) and ones that return a ledger-assigned id
 * (`token.issue`, `domain.create`) are not.
 *
 * The confidential token methods are one transaction each here: none merges
 * an inbox or locks a holder first, so queue `token.mergeInbox` or
 * `token.lock` ahead of the operation that needs it. Their proofs are built
 * when the Batch is assembled, each against the balance the operations before
 * it leave behind, so a merge and a send can share a Batch.
 *
 * `from` and `sponsor` are the only options a batched operation accepts;
 * `from` defaults to the Batch's own `from`. Fees, dry-runs and idempotency
 * belong to the Batch.
 *
 * An operation belongs to the `submit` call whose builder made it, and can be
 * used in its array once.
 */
export interface BatchBuilder {
  /** Batchable `client.xrp` writes. */
  readonly xrp: BatchView<
    XRP,
    'transfer' | 'buyOffer' | 'sellOffer' | 'cancelOffer'
  >

  /** Batchable `client.iou` writes. */
  readonly iou: BatchView<
    IOU,
    | 'authorize'
    | 'clawback'
    | 'transfer'
    | 'buyOffer'
    | 'sellOffer'
    | 'cancelOffer'
  >

  /** Batchable `client.token` writes. */
  readonly token: BatchView<
    Token,
    | 'authorize'
    | 'unauthorize'
    | 'grantHolder'
    | 'revokeHolder'
    | 'lock'
    | 'unlock'
    | 'destroy'
    | 'transfer'
    | 'clawback'
    | 'enableConfidential'
    | 'convertToConfidential'
    | 'mergeInbox'
    | 'confidentialTransfer'
    | 'convertToPublic'
    | 'confidentialClawback'
  >

  /** Batchable `client.credential` writes. */
  readonly credential: BatchView<Credential, 'issue' | 'accept' | 'delete'>

  /** Batchable `client.domain` writes. */
  readonly domain: BatchView<Domain, 'setCredentials' | 'delete'>

  /** Batchable `client.account` writes. */
  readonly account: BatchView<
    AccountVertical,
    'set' | 'setRegularKey' | 'depositPreauth'
  >
}

/** Options for `batch.submit`. */
export interface BatchSubmitOptions {
  /**
   * The account that submits the Batch and pays its whole fee; defaults to the
   * primary signer's primary account. Operations without their own `from` act
   * as this account. Any other account with an operation in the Batch
   * co-signs it.
   */
  readonly from?: AccountSelector

  /**
   * A prior submission's `idempotencyKey` (from its result). Auto-generated
   * when omitted.
   */
  readonly idempotencyKey?: string
}

/** The value of {@link BatchStep.result} for an inner transaction the ledger did not apply. */
export const BATCH_NOT_APPLIED = 'notApplied'

/** What happened to one inner transaction of a Batch. */
export interface BatchStep {
  /**
   * The inner transaction's hash. Known before the Batch is submitted when the
   * SDK assembles it; read from the ledger afterwards when a backend such as
   * Ripple Custody builds the Batch itself.
   */
  readonly hash: string

  /** Its transaction type, e.g. `Payment`. */
  readonly transactionType: string

  /** The account it acts for. */
  readonly account: string

  /**
   * The ledger's result code (`tesSUCCESS`, or a `tec…` code), or
   * {@link BATCH_NOT_APPLIED} when the Batch's mode left it out.
   */
  readonly result: string

  /**
   * Whether the transaction is recorded on the ledger. A `tec` result is: it
   * failed, but it used its sequence number. A `notApplied` one is not.
   */
  readonly applied: boolean
}

/**
 * How a Batch ended, judged from its inner transactions and its mode. The outer
 * Batch transaction itself succeeds even when every inner transaction fails, so
 * its own result says nothing.
 *
 * - `success`: everything the mode intended happened (`onlyOne`: one succeeded).
 * - `partial`: some inner transactions succeeded and some did not
 *   (`untilFailure` and `independent` only).
 * - `failed`: no inner transaction succeeded.
 */
export type BatchStatus = 'success' | 'partial' | 'failed'

/** The outcome of a Batch: its status and one step per inner transaction, in order. */
export interface BatchOutcome {
  /** The mode the Batch ran in. */
  readonly mode: BatchMode

  /** How the Batch ended. */
  readonly status: BatchStatus

  /** One entry per inner transaction, in the order they were given. */
  readonly steps: readonly BatchStep[]
}

/** Parameters for `batch.retrieve`. */
export interface BatchRetrieveParams {
  /** The hash of the outer Batch transaction. */
  readonly hash: string
}

/** The outer transaction of a Batch read from the ledger. */
export interface BatchOuter {
  /** The outer Batch transaction's hash. */
  readonly hash: string

  /** The account that submitted the Batch and paid its fee. */
  readonly account: string

  /** The mode the Batch ran in. */
  readonly mode: BatchMode

  /**
   * The outer transaction's own result code. It is `tesSUCCESS` even when
   * inner transactions failed, so read the outcome from `status` and `inner`.
   */
  readonly result: string

  /** The validated ledger the Batch is in. */
  readonly ledgerIndex: number
}

/** A Batch as the ledger recorded it. */
export interface BatchData {
  /** The outer Batch transaction. */
  readonly outer: BatchOuter

  /** How the Batch ended, judged from its inner transactions and its mode. */
  readonly status: BatchStatus

  /**
   * One entry per inner transaction, in the order the Batch carries them. An
   * inner transaction the mode left out is listed with the result
   * {@link BATCH_NOT_APPLIED}.
   */
  readonly inner: readonly BatchStep[]
}

/** Result of `batch.retrieve`. */
export interface BatchRetrieveResult {
  /** The queried hash. */
  readonly batchID: string

  /**
   * The Batch, or `undefined` if the server has no validated transaction with
   * that hash. A server that keeps only part of the ledger history answers the
   * same way for a Batch older than what it holds.
   */
  readonly data: BatchData | undefined
}

/** Parameters for `account.listBatches`. */
export interface BatchListParams {
  /**
   * The account whose Batches to list.
   *
   * @defaultValue The primary signer's account.
   */
  readonly account?: ReadAccount

  /**
   * The most Batches to return.
   *
   * @defaultValue 20
   */
  readonly limit?: number

  /**
   * Optional: the `cursor` of an earlier result for the same account, to read
   * the Batches that come after the ones it returned. Omit it to start from
   * the account's newest transaction. A cursor from another account, or one
   * that points at a ledger the server no longer holds, is refused.
   */
  readonly cursor?: string
}

/** One Batch in `account.listBatches`. */
export interface BatchSummary {
  /** The outer Batch transaction's hash; pass it to `batch.retrieve`. */
  readonly hash: string

  /** The mode the Batch ran in. */
  readonly mode: BatchMode

  /**
   * The outer transaction's own result code. It does not say whether the inner
   * transactions succeeded: `batch.retrieve` does.
   */
  readonly result: string

  /** The validated ledger the Batch is in. */
  readonly ledgerIndex: number

  /** How many inner transactions the Batch carries. */
  readonly innerCount: number
}

/** Result of `account.listBatches`: `batches[i]` corresponds to `data[i]`. */
export interface BatchListResult {
  /** The hash of each Batch, newest first. */
  readonly batches: readonly string[]

  /** The Batches, newest first. */
  readonly data: readonly BatchSummary[]

  /**
   * Whether the search stopped at `limit` with older history left to read, so
   * the account may have older Batches than these. `false` means the list
   * reaches back to the oldest transaction the server holds for the account.
   * That is the start of the account's history on a full-history server; a
   * server that keeps only part of the ledger history may be missing older
   * Batches.
   */
  readonly hasMore: boolean

  /**
   * Where the search stopped, present whenever `hasMore` is `true`. Pass it
   * as `cursor` to read the Batches that come next; treat it as opaque.
   */
  readonly cursor?: string
}

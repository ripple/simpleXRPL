import type { AccountSelector, SubmissionResult } from '../domain/index.js'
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
 * The only option a batched operation takes. Fees, dry-runs and idempotency
 * belong to the Batch as a whole, so a write method's other options are not
 * offered here.
 */
export interface BatchOperationOptions {
  /** The account this operation acts as; defaults to the Batch's `from`. */
  readonly from?: AccountSelector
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
 * `from` is the only option a batched operation accepts; it defaults to the
 * Batch's own `from`. Fees, dry-runs and idempotency belong to the Batch.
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

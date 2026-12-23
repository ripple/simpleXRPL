import type { ConfidentialKeypair } from 'xrpl'

import type { ConfidentialKeyStore } from '../confidential/keys.js'
import type {
  Account,
  AccountSelector,
  ConfidentialOperation,
  SubmissionResult,
} from '../domain/index.js'
import type { LedgerPort } from '../ports/index.js'

import type { SubmitRequest } from './pipeline.js'

/**
 * The subset of the client the pipeline depends on. `SimpleXRPLClient`
 * implements it; verticals receive it so the pipeline stays decoupled from the
 * concrete client (avoids an import cycle).
 */
export interface SubmissionHost {
  /** The shared ledger connection for autofill and Local/raw submission. */
  readonly ledger: LedgerPort

  /** Resolve the account an operation acts on. */
  resolveAccount: (selector?: AccountSelector) => Account

  /**
   * Register a locally-signed account at runtime so subsequent operations can act on
   * it. Used by `Account.create` to make a freshly generated account usable
   * (e.g. by `Account.fund` / `Account.activate`).
   */
  registerLocalAccount: (seed: string) => Account

  /**
   * The primary signer's account address, or `undefined` on a no-signer client.
   * Read methods use this as the default account to query; it never throws, so
   * reads stay available without credentials (the caller passes an address).
   */
  primaryAddress: () => string | undefined

  /**
   * Poll the custodian's transaction layer until the on-chain transaction linked
   * to `intentId` is confirmed, then return its MPT issuance ID. Present only
   * when the primary signer supports custody-side transaction observation (e.g.
   * Ripple Custody). `Token.issue` uses this to deterministically recover the
   * issuance ID without querying the XRPL ledger.
   *
   * @param intentId - The intent/order ID to look up.
   * @returns The MPT issuance ID, or an empty string on timeout.
   */
  pollMptIssuanceId?: (intentId: string) => Promise<string>

  /**
   * The confidential keys bound to accounts on this client, used to build and
   * read confidential token balances. Absent on a host that holds none.
   */
  readonly confidentialKeys?: ConfidentialKeyStore

  /**
   * Capture mode. When set, a write records its fully built, validated
   * submission here instead of signing and submitting it, and receives the
   * returned placeholder in place of a real result.
   *
   * `Batch` uses this to collect inner transactions from the verticals' own
   * write methods, so a batched operation is built and validated by exactly
   * the code that would have submitted it on its own.
   *
   * @param request - The submission the write would have made.
   * @returns A placeholder result; nothing was submitted.
   */
  capture?: (request: SubmitRequest) => SubmissionResult

  /**
   * Capture mode for a confidential token operation. Its proof is bound to
   * the transaction's final sequence number and to the balance the previous
   * operation leaves behind, neither of which is known until the whole Batch
   * is laid out. So the operation is recorded as a recipe here, and its
   * transaction is built when the Batch is assembled.
   *
   * @param queued - The operation to build later, with the account it acts as.
   * @returns A placeholder result; nothing was built or submitted.
   */
  captureConfidential?: (
    queued: QueuedConfidentialOperation,
  ) => SubmissionResult
}

/** A confidential token operation recorded for a Batch instead of submitted. */
export interface QueuedConfidentialOperation {
  /** What to do: the operation, without the key that proves it. */
  readonly operation: ConfidentialOperation

  /**
   * The account's confidential key, when this client holds it and so builds
   * the transaction. Absent when the account's signer holds the key.
   */
  readonly keypair?: ConfidentialKeypair

  /** The resolved account the operation acts as. */
  readonly account: Account

  /**
   * A ticket of the account for the transaction to use, when the caller
   * supplied one. Only a signer that builds the transaction inside a Batch
   * takes one.
   */
  readonly ticketSequence?: number

  /**
   * The caller's per-submission options, passed on untouched so whatever
   * handles the operation honours or refuses them: the signer on its own
   * submission, the Batch for an inner transaction, which takes none.
   */
  readonly options?: ConfidentialSubmitOptions
}

/** The per-submission options a confidential operation passes on. */
export type ConfidentialSubmitOptions = Pick<
  SubmitRequest,
  'fee' | 'dryRun' | 'idempotencyKey' | 'sponsor'
>

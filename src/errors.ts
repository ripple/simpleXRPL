/* eslint-disable max-classes-per-file -- the error hierarchy lives in one file */
import type { BatchOutcome } from './batch/types.js'
import { readErrorBody } from './custodians/ripple/transport/error-body.js'
import type { CustodianKind, SubmissionResult } from './domain/model.js'
import type { components } from './generated/custody.js'

/**
 * Base class for every error thrown by simpleXRPL. Errors are pass-through but
 * typed: distinct underlying failure modes are not flattened into one class.
 */
export class SimpleXRPLError extends Error {
  public override readonly name: string

  /**
   * Construct a SimpleXRPLError.
   *
   * @param message - A human-readable description of the failure.
   * @param options - Optional settings.
   * @param options.cause - The underlying error, for error chaining.
   */
  public constructor(message = '', options?: { cause?: unknown }) {
    super(message, options)
    this.name = this.constructor.name
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- captureStackTrace is absent in some runtimes
    if (Error.captureStackTrace != null) {
      Error.captureStackTrace(this, this.constructor)
    }
  }
}

/**
 * Pre-flight validation failed (intent shape, amount precision, flag rules, or
 * a custodian dry-run rejection).
 */
export class IntentValidationError extends SimpleXRPLError {}

/**
 * A Ripple Custody dry-run pre-flight reported the intent would fail, so it was
 * not submitted. Custody's full answer is kept on `response`: its `errors`, and
 * for a transaction order the `result` and fee `estimate`.
 */
export class DryRunFailedError extends IntentValidationError {
  /** Custody's dry-run response. */
  public readonly response: components['schemas']['Core_IntentDryRunResponse']

  /**
   * Construct a DryRunFailedError.
   *
   * @param message - What failed, from Custody's diagnostics.
   * @param response - Custody's dry-run response.
   */
  public constructor(
    message: string,
    response: components['schemas']['Core_IntentDryRunResponse'],
  ) {
    super(message)
    this.response = response
  }
}

/**
 * The resolved custodian cannot sign the requested transactor and the
 * raw-signing fallback is not available.
 */
export class SignerCapabilityError extends SimpleXRPLError {}

/**
 * A write was attempted on a client with no signer configured.
 */
export class NoSignerError extends SimpleXRPLError {}

/**
 * A confidential balance operation could not find or use the confidential
 * key it needs: none is bound to the account on this client, the bound key is
 * not the one registered on the ledger, or the key material is malformed.
 */
export class ConfidentialKeyError extends SimpleXRPLError {}

/**
 * The requested account is not registered on the client.
 */
export class AccountNotFoundError extends SimpleXRPLError {
  public readonly account: string

  /**
   * Construct an AccountNotFoundError.
   *
   * @param account - The r-address that could not be resolved.
   */
  public constructor(account: string) {
    super(`Account not found: ${account}`)
    this.account = account
  }
}

/**
 * The same r-address was discovered under more than one custodian at init; the
 * caller must drop one or supply an explicit per-call override.
 */
export class AmbiguousAccountError extends SimpleXRPLError {
  public readonly account: string
  public readonly custodians: readonly CustodianKind[]

  /**
   * Construct an AmbiguousAccountError.
   *
   * @param account - The r-address registered under multiple custodians.
   * @param custodians - The kinds of the custodians that claim the account.
   */
  public constructor(account: string, custodians: readonly CustodianKind[]) {
    super(`Account ${account} is registered under multiple custodians`)
    this.account = account
    this.custodians = custodians
  }
}

/**
 * An account exists at a custodian, but only on XRPL network(s) other than the
 * one the client is connected to. The SDK refuses to route a transaction to the
 * wrong network (which would silently strand it), so point the client's
 * `xrpldUrl` at a node on a matching network, or register the address on this
 * network at the custodian.
 */
export class NetworkMismatchError extends SimpleXRPLError {
  public readonly account: string
  public readonly clientNetworkId: number | undefined
  public readonly availableNetworkIds: readonly number[]

  /**
   * Construct a NetworkMismatchError.
   *
   * @param account - The r-address that has no record on the client's network.
   * @param clientNetworkId - The network id the client is connected to, or
   *   `undefined` when it could not be determined.
   * @param availableNetworkIds - The network ids the account does exist on.
   */
  public constructor(
    account: string,
    clientNetworkId: number | undefined,
    availableNetworkIds: readonly number[],
  ) {
    const on = availableNetworkIds.join(', ')
    super(
      `Account ${account} is not available on the client's XRPL network ` +
        `(network id ${clientNetworkId ?? 'unknown'}); it exists on network ` +
        `id(s) [${on}]. Point the client's xrpldUrl at a node on a matching ` +
        `network, or register the address on this network at the custodian.`,
    )
    this.account = account
    this.clientNetworkId = clientNetworkId
    this.availableNetworkIds = availableNetworkIds
  }
}

/**
 * Two configured signers point at the same backend tenant — the same
 * `kind` and the same `tenantId`. The client rejects this at init so
 * one backend is never registered twice; drop the duplicate signer.
 */
export class DuplicateSignerError extends SimpleXRPLError {
  public readonly kind: CustodianKind
  public readonly tenantId: string

  /**
   * Construct a DuplicateSignerError.
   *
   * @param kind - The custodian kind registered more than once.
   * @param tenantId - The shared backend tenant id.
   */
  public constructor(kind: CustodianKind, tenantId: string) {
    super(
      `Two ${kind} signers are configured for the same tenant '${tenantId}'; register each backend tenant once`,
    )
    this.kind = kind
    this.tenantId = tenantId
  }
}

/**
 * A Ripple Custody API call returned an error. The message leads with Custody's
 * own reason and explanation; they, a diagnostic `hint`, and the full response
 * body are also kept as fields for the caller to inspect.
 */
export class CustodyApiError extends SimpleXRPLError {
  /** The HTTP status code. */
  public readonly status: number
  /** Custody's error type, e.g. `InvalidIntentError`, when it named one. */
  public readonly reason?: string
  /** Custody's explanation of the error, when it gave one. */
  public readonly detail?: string
  /**
   * What to try next, when known: Custody's own `processing.hint`, and/or
   * simpleXRPL's note on a known Custody server bug that matches the failure.
   */
  public readonly hint?: string
  /** The full response body, as Custody sent it. */
  public readonly raw: unknown

  /**
   * Construct a CustodyApiError, reading the reason, detail, and any Custody
   * hint out of the response body.
   *
   * @param status - The HTTP status code.
   * @param raw - The full response body.
   * @param hint - An extra hint, added after any hint Custody gave.
   */
  public constructor(status: number, raw: unknown, hint?: string) {
    const body = readErrorBody(raw)
    const hints = [body.hint, hint].filter((part) => part !== undefined)
    const joinedHint = hints.length === 0 ? undefined : hints.join('\n')
    const label =
      body.reason === undefined ? `${status}` : `${status} ${body.reason}`
    const detail = body.detail === undefined ? '' : `: ${body.detail}`
    const hintLine = joinedHint === undefined ? '' : `\n${joinedHint}`
    super(`Custody API error (${label})${detail}${hintLine}`)
    this.status = status
    this.reason = body.reason
    this.detail = body.detail
    this.hint = joinedHint
    this.raw = raw
  }

  /**
   * A plain-object form for structured logs (an `Error`'s own `message` and
   * `name` don't survive `JSON.stringify`). The raw body is left out; it stays
   * on {@link CustodyApiError.raw}.
   *
   * @returns The error's name, message, status, reason, detail, and hint.
   */
  public toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      status: this.status,
      reason: this.reason,
      detail: this.detail,
      hint: this.hint,
    }
  }
}

/**
 * Authenticating with Ripple Custody failed (challenge/JWT exchange or refresh),
 * or Custody refused a request's credentials with a `401` that a token refresh
 * did not fix. In the second case the `401` response is the `cause` — see
 * {@link CustodyAuthError.apiError} — and the subclasses
 * {@link CustodySignatureError} and {@link CustodyPermissionError} name the
 * two failures a refresh can't recover.
 */
export class CustodyAuthError extends SimpleXRPLError {
  /**
   * The `401` Custody returned, when the API itself refused the request.
   *
   * @returns The Custody response, or `undefined` for a local auth failure.
   */
  public get apiError(): CustodyApiError | undefined {
    return this.cause instanceof CustodyApiError ? this.cause : undefined
  }

  /**
   * A plain-object form for structured logs (an `Error`'s own `message` and
   * `name` don't survive `JSON.stringify`).
   *
   * @returns The error's name and message, and the Custody response if any.
   */
  public toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      ...(this.apiError === undefined
        ? {}
        : { apiError: this.apiError.toJSON() }),
    }
  }
}

/**
 * Custody rejected a request's signature (`401 InvalidSignatureError`): the
 * body was signed with a key Custody doesn't hold for the API user, or Custody
 * verified different bytes than were signed.
 */
export class CustodySignatureError extends CustodyAuthError {}

/**
 * Custody refused the request because the API user isn't allowed to make it
 * (`401 PermissionDeniedError`), e.g. it has no role that grants the action.
 */
export class CustodyPermissionError extends CustodyAuthError {}

/**
 * A Ripple Custody request got no response within its timeout
 * (`requestTimeoutMs`, 30 s by default). Its outcome is **unknown**: Custody
 * may still have processed it. For an intent proposal, `intentId` is the id it
 * was proposed under — check it with `api.waitForIntent`, or re-submit with the
 * same idempotency key (an intent already accepted under that id isn't
 * created twice).
 */
export class CustodyTimeoutError extends SimpleXRPLError {
  /** The HTTP method. */
  public readonly method: string
  /** The request path, e.g. `/v1/intents`. */
  public readonly path: string
  /** How long the request ran before it was abandoned. */
  public readonly timeoutMs: number
  /** For an intent proposal, the id it was proposed under. */
  public readonly intentId?: string

  /**
   * Construct a CustodyTimeoutError.
   *
   * @param request - The request that timed out.
   * @param request.method - The HTTP method.
   * @param request.path - The request path.
   * @param request.timeoutMs - The timeout that elapsed.
   * @param request.intentId - For an intent proposal, its id.
   * @param options - Optional settings.
   * @param options.cause - The transport's abort error.
   */
  public constructor(
    request: {
      method: string
      path: string
      timeoutMs: number
      intentId?: string
    },
    options?: { cause?: unknown },
  ) {
    const intent =
      request.intentId === undefined
        ? ''
        : ` The intent was proposed as ${request.intentId}: check it with ` +
          'api.waitForIntent, or re-submit with that idempotency key.'
    super(
      `Custody ${request.method} ${request.path} got no response within ` +
        `${request.timeoutMs} ms; it may still have been processed.${intent}`,
      options,
    )
    this.method = request.method
    this.path = request.path
    this.timeoutMs = request.timeoutMs
    this.intentId = request.intentId
  }
}

/** Labels for each capability kind, as they read in an error message. */
const CAPABILITY_LABELS = {
  endpoint: 'endpoint',
  xrplOperation: 'native XRPL operation',
  intentType: 'intent type',
} as const

/**
 * A call needs something the Ripple Custody instance's version doesn't support
 * — an endpoint, a native XRPL operation, or an intent type — so it was blocked
 * before reaching the network. Thrown only when the version is known (detected
 * from the instance, or pinned with `apiVersion`).
 */
export class UnsupportedInVersionError extends SimpleXRPLError {
  /** What kind of capability is missing. */
  public readonly kind: keyof typeof CAPABILITY_LABELS
  /** The missing capability, e.g. `POST /v1/exports/movement` or `MPTokenIssuanceCreate`. */
  public readonly capability: string
  /** The SDK call that needed it. */
  public readonly sdkMethod: string
  /** The Custody version checked against. */
  public readonly appVersion: string
  /** Whether that version was detected from the instance or pinned. */
  public readonly source: 'detected' | 'pinned'
  /**
   * Where the capability is served, when known — e.g. `official 1.37–1.43` or
   * `devbox (cmpt)`.
   */
  public readonly availability: string | undefined

  /**
   * Construct an UnsupportedInVersionError.
   *
   * @param details - What is missing and where.
   * @param details.kind - What kind of capability is missing.
   * @param details.capability - The missing capability.
   * @param details.sdkMethod - The SDK call that needed it.
   * @param details.appVersion - The Custody version checked against.
   * @param details.source - Whether that version was detected or pinned.
   * @param details.availability - Where the capability is served, if known.
   * @param details.detail - An extra sentence explaining the gap, if any.
   */
  public constructor(details: {
    kind: keyof typeof CAPABILITY_LABELS
    capability: string
    sdkMethod: string
    appVersion: string
    source: 'detected' | 'pinned'
    availability?: string
    detail?: string
  }) {
    const hint =
      details.availability === undefined
        ? ''
        : ` It is available in: ${details.availability}.`
    const detail = details.detail === undefined ? '' : ` ${details.detail}`
    super(
      `${details.sdkMethod} needs the ${CAPABILITY_LABELS[details.kind]} ` +
        `'${details.capability}', which Ripple Custody ${details.appVersion} ` +
        `(${details.source}) does not support.${hint}${detail}`,
    )
    this.kind = details.kind
    this.capability = details.capability
    this.sdkMethod = details.sdkMethod
    this.appVersion = details.appVersion
    this.source = details.source
    this.availability = details.availability
  }
}

/**
 * Authenticating with Palisade failed (API key).
 */
export class PalisadeAuthError extends SimpleXRPLError {}

/**
 * A Palisade API call returned an error. The diagnostic `hint` (the
 * `rpcStatus.message` Palisade's equivalent of Custody's `processing.hint`)
 * and full response body are preserved for the caller to surface.
 */
export class PalisadeApiError extends SimpleXRPLError {
  public readonly status: number
  public readonly hint?: string
  public readonly raw: unknown

  /**
   * Construct a PalisadeApiError.
   *
   * @param status - The HTTP status code.
   * @param raw - The full response body.
   * @param hint - Palisade's `rpcStatus.message`, preserved verbatim.
   */
  public constructor(status: number, raw: unknown, hint?: string) {
    super(`Palisade API error (${status})`)
    this.status = status
    this.raw = raw
    this.hint = hint
  }
}

/**
 * A Palisade transaction reached a terminal governance-layer failure — the
 * approval was `REJECTED`, or Palisade marked it `FAILED` — before it ever
 * reached the ledger. Distinct from {@link XrpldSubmitError} (an on-ledger
 * engine failure) and {@link IntentPendingError} (still in flight): this
 * transaction is dead and will not apply. The `status` and any `attributes`
 * Palisade attached are preserved, since the transaction may not be readable
 * again without credentials the caller lacks.
 */
export class PalisadeRejectedError extends SimpleXRPLError {
  public readonly transactionId: string
  public readonly status: string
  public readonly action?: string
  public readonly attributes: Readonly<Record<string, unknown>>

  /**
   * Construct a PalisadeRejectedError.
   *
   * @param transactionId - The Palisade transaction id.
   * @param status - The terminal status (`REJECTED` or `FAILED`).
   * @param details - The transaction's action and attributes, for diagnosis.
   * @param details.action - The Palisade action, when present.
   * @param details.attributes - Palisade-attached attributes, when present.
   */
  public constructor(
    transactionId: string,
    status: string,
    details?: {
      action?: string
      attributes?: Readonly<Record<string, unknown>>
    },
  ) {
    const parts = [
      details?.action === undefined ? '' : `action=${details.action}`,
      ...Object.entries(details?.attributes ?? {}).map(
        ([key, value]) => `${key}=${String(value)}`,
      ),
    ].filter((part) => part.length > 0)
    const context = parts.length === 0 ? '' : ` (${parts.join(', ')})`
    super(`Palisade transaction ${transactionId} ${status}${context}`)
    this.transactionId = transactionId
    this.status = status
    this.action = details?.action
    this.attributes = details?.attributes ?? {}
  }
}

/**
 * Not a failure — a "still waiting" signal raised when a custodian intent has
 * not reached a terminal state before the SDK's timeout. Resume later with the
 * carried `intentId`.
 */
export class IntentPendingError extends SimpleXRPLError {
  public readonly intentId: string
  public readonly custodian: 'ripple-custody' | 'palisade-custody'
  public readonly lastState: string

  /**
   * Construct an IntentPendingError.
   *
   * @param intentId - The custodian intent id to resume with.
   * @param custodian - The custodian kind that owns the intent.
   * @param lastState - The last observed (non-terminal) state.
   */
  public constructor(
    intentId: string,
    custodian: 'ripple-custody' | 'palisade-custody',
    lastState: string,
  ) {
    super(`Intent ${intentId} is still pending (${lastState})`)
    this.intentId = intentId
    this.custodian = custodian
    this.lastState = lastState
  }
}

/**
 * A xrpld submission was rejected. The `engineResult` and full response are
 * preserved verbatim.
 */
export class XrpldSubmitError extends SimpleXRPLError {
  public readonly engineResult: string
  public readonly raw: unknown

  /**
   * Construct a XrpldSubmitError.
   *
   * @param engineResult - The xrpld engine result code (e.g. `tecPATH_DRY`).
   * @param raw - The full xrpld response.
   */
  public constructor(engineResult: string, raw: unknown) {
    super(`xrpld submission failed: ${engineResult}`)
    this.engineResult = engineResult
    this.raw = raw
  }
}

/**
 * A multi-step operation failed partway through. simpleXRPL does not roll back; the
 * already-committed steps are carried so the caller can reconcile manually.
 */
export class MultiStepFailureError extends SimpleXRPLError {
  public readonly committed: readonly SubmissionResult[]
  public readonly failed: {
    readonly step: number
    readonly error: SimpleXRPLError
  }

  /**
   * Construct a MultiStepFailureError.
   *
   * @param committed - Sub-transactions that succeeded before the failure.
   * @param failed - The step that failed.
   * @param failed.step - The zero-based index of the failed step.
   * @param failed.error - The error that the failed step threw.
   */
  public constructor(
    committed: readonly SubmissionResult[],
    failed: { readonly step: number; readonly error: SimpleXRPLError },
  ) {
    super(`Multi-step operation failed at step ${failed.step}`)
    this.committed = committed
    this.failed = failed
  }
}

/**
 * A Batch was submitted, but none of its inner transactions succeeded, so it
 * did nothing it was meant to. The outer Batch transaction is still recorded
 * on the ledger and its fee is spent.
 *
 * A Batch that ends with only some inner transactions applied (possible in
 * `untilFailure` and `independent` modes) does not throw: it returns with
 * status `partial`.
 */
export class BatchFailedError extends SimpleXRPLError {
  /** The Batch's mode, status (`failed`) and per-inner-transaction steps. */
  public readonly outcome: BatchOutcome

  /** The hash of the outer Batch transaction. */
  public readonly txHash: string | undefined

  /**
   * Construct a BatchFailedError.
   *
   * @param outcome - The failed Batch's outcome.
   * @param txHash - The hash of the outer Batch transaction.
   */
  public constructor(outcome: BatchOutcome, txHash: string | undefined) {
    const results = outcome.steps
      .map((step) => `${step.transactionType} ${step.result}`)
      .join(', ')
    const cause =
      outcome.mode === 'allOrNothing'
        ? ' In allOrNothing mode the ledger discards every inner transaction when one fails, without recording which one or why.'
        : ''
    super(
      `Batch failed (${outcome.mode}): no inner transaction succeeded [${results}].${cause}`,
    )
    this.outcome = outcome
    this.txHash = txHash
  }
}

/**
 * A custodian asked an account to co-sign something other than the Batch the
 * caller described: the bytes it presented for signing do not match the ones
 * the SDK computed from the caller's own operations.
 *
 * Nothing was signed and nothing was submitted.
 */
export class BatchSigningMismatchError extends SimpleXRPLError {
  /** The co-signing account the mismatch was found for, when it concerns one. */
  public readonly account: string | undefined

  /**
   * Construct a BatchSigningMismatchError.
   *
   * @param message - What did not match.
   * @param account - The co-signing account concerned, if any.
   */
  public constructor(message: string, account?: string) {
    super(message)
    this.account = account
  }
}

/**
 * An account that had to co-sign a Batch did not: its signer refused, timed
 * out, or is still waiting for approval.
 *
 * The Batch was not proposed and nothing was submitted. An intent id in the
 * cause refers to the co-signature request, not to the Batch.
 */
export class BatchCosignError extends SimpleXRPLError {
  /** The account whose co-signature is missing. */
  public readonly account: string

  /**
   * Construct a BatchCosignError.
   *
   * @param account - The co-signing account.
   * @param cause - Why its signer produced no signature.
   */
  public constructor(account: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(
      `${account} did not co-sign this Batch: ${reason} The Batch was not ` +
        'proposed and nothing was submitted; any intent named here is the ' +
        'co-signature request, not the Batch.',
      { cause },
    )
    this.account = account
  }
}

/**
 * The Batch found on the ledger for a submission is not the one the caller
 * described. The usual cause is an idempotency key reused for different
 * operations: the key resolved to the Batch it first created.
 *
 * The Batch named by `txHash` is on the ledger. Its inner results were not
 * reported, because they do not belong to the operations just passed in.
 */
export class BatchMismatchError extends SimpleXRPLError {
  /** The hash of the Batch that is on the ledger. */
  public readonly txHash: string | undefined

  /**
   * Construct a BatchMismatchError.
   *
   * @param difference - What differs, in a few words.
   * @param txHash - The hash of the Batch on the ledger.
   */
  public constructor(difference: string, txHash: string | undefined) {
    super(
      `The Batch on the ledger for this submission (${txHash ?? 'hash unknown'}) ` +
        `is not the one described: ${difference}. If the idempotency key was ` +
        'used before, it resolved to the Batch it first created. Do not read ' +
        'its results as the outcome of these operations.',
    )
    this.txHash = txHash
  }
}

/**
 * A Batch is validated on the ledger, but the SDK could not read what happened
 * to its inner transactions (the ledger lookups failed or never gave a definite
 * answer). Thrown by `batch.submit` after the Batch landed, and by
 * `batch.retrieve`.
 *
 * The Batch is on the ledger: if you submitted it, do not submit it again.
 * Read it with `client.batch.retrieve`, or look the inner transactions up by
 * hash (`innerHashes`), to see which were applied.
 */
export class BatchOutcomeUnknownError extends SimpleXRPLError {
  /** The hash of the outer Batch transaction. */
  public readonly txHash: string | undefined

  /** The inner transaction hashes, in the order the operations were given. */
  public readonly innerHashes: readonly string[]

  /**
   * Construct a BatchOutcomeUnknownError.
   *
   * @param details - The Batch's hashes.
   * @param details.txHash - The hash of the outer Batch transaction.
   * @param details.innerHashes - The inner transaction hashes, in order.
   * @param options - Optional settings.
   * @param options.cause - The last lookup failure.
   */
  public constructor(
    details: {
      readonly txHash: string | undefined
      readonly innerHashes: readonly string[]
    },
    options?: { cause?: unknown },
  ) {
    super(
      `The Batch is validated on the ledger (${details.txHash ?? 'hash unknown'}), ` +
        'but the result of its inner transactions could not be read. If you ' +
        'submitted it, do not submit it again. Read it with ' +
        '`client.batch.retrieve`, or look the inner transactions up by hash, ' +
        'to see which were applied.',
      options,
    )
    this.txHash = details.txHash
    this.innerHashes = details.innerHashes
  }
}

/**
 * A transaction is validated on the ledger, but with a different party than
 * the one its Ripple Custody reference (`{ accountId }` or `{ endpointId }`)
 * resolved to when the write was called. Custody resolves a reference itself
 * when it builds the transaction, so the two can differ if the account or
 * endpoint was changed in between, or if the idempotency key was used before
 * for a different party and resolved to that earlier transaction.
 *
 * The transaction is on the ledger, and the message gives its hash: do not
 * submit it again. Read it to see where it went.
 */
export class PartyMismatchError extends SimpleXRPLError {}

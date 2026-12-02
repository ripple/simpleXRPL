import { decode, decodeAccountID } from 'xrpl'

import type { OnChainResult } from '../../../domain/index.js'
import { CustodyTimeoutError, IntentValidationError } from '../../../errors.js'
import type { components } from '../../../generated/custody.js'
import type { PollSchedule } from '../../poll-schedule.js'
import { pollDelayMs, sleep } from '../../poll-schedule.js'
import type { CustodyHttpClient } from '../transport/custody-http-client.js'

type ApiTransaction = components['schemas']['Core_ApiTransaction']
type TransactionsCollection =
  components['schemas']['Core_TransactionsCollection']

/** Poll cadence for ledger confirmation, backing off. See {@link pollDelayMs}. */
const POLL_SCHEDULE: PollSchedule = { initialMs: 5000, maxMs: 30_000 }

/** Radix for hex-encoding the sequence when reconstructing an issuance id. */
const HEX_RADIX = 16

/** Hex-digit width of the 4-byte big-endian sequence prefix of an issuance id. */
const SEQUENCE_HEX_WIDTH = 8

/**
 * Recover an `MPTokenIssuanceID` from a signed `MPTokenIssuanceCreate` blob.
 *
 * Custody can report a transaction as `Confirmed` while leaving the structured
 * `ledgerData` null, so the issuance id isn't always readable from `tokenData`.
 * It is deterministic, though: the id is the creating transaction's `Sequence`
 * (4-byte big-endian) followed by the 20-byte issuer account id. We reconstruct
 * it from the signed `rawTransaction` when the structured field is missing.
 *
 * @param rawTransaction - The signed transaction blob (hex), if present.
 * @returns The 192-bit issuance id (hex), or `undefined` when the blob is
 *   absent, undecodable, or not an `MPTokenIssuanceCreate` bearing a sequence.
 */
function mptIssuanceIdFromRaw(
  rawTransaction: string | undefined,
): string | undefined {
  if (rawTransaction === undefined) {
    return undefined
  }
  let tx: ReturnType<typeof decode>
  try {
    tx = decode(rawTransaction)
  } catch {
    return undefined
  }
  if (
    tx.TransactionType !== 'MPTokenIssuanceCreate' ||
    typeof tx.Account !== 'string' ||
    typeof tx.Sequence !== 'number' ||
    tx.Sequence === 0
  ) {
    return undefined
  }
  const sequence = tx.Sequence
  const account = tx.Account
  const sequenceHex = sequence
    .toString(HEX_RADIX)
    .toUpperCase()
    .padStart(SEQUENCE_HEX_WIDTH, '0')
  const accountIdHex = Buffer.from(decodeAccountID(account))
    .toString('hex')
    .toUpperCase()
  return `${sequenceHex}${accountIdHex}`
}

/**
 * Pick the transaction an order is currently represented by. A fee-bumped
 * resubmission leaves the superseded attempt behind under the same
 * `orderReference.Id`, marked `Replaced` on the ledger; only the surviving
 * attempt says whether the order lands. So `Replaced` attempts are dropped and
 * the newest of the rest is taken — sorted here, so the choice doesn't depend
 * on the endpoint's ordering.
 *
 * @param items - The order's transactions.
 * @returns The current attempt, or `undefined` while none survives (e.g. only
 *   the replaced attempt is registered so far).
 */
function currentTransaction(
  items: readonly ApiTransaction[],
): ApiTransaction | undefined {
  return (
    items
      .filter((item) => item.ledgerTransactionData?.ledgerStatus !== 'Replaced')
      // `registeredAt` is ISO-8601, so it sorts as text.
      .sort((left, right) =>
        right.registeredAt.localeCompare(left.registeredAt),
      )[0]
  )
}

/**
 * Why a transaction will never confirm, if it won't. It is dead when the ledger
 * recorded a `failure` (`FailedOnChain`, or `PartiallyFailedOnChain`, which
 * isn't the clean success the caller asked for either), when it `Expired` out
 * of every ledger it could have applied in, or when Custody gave up on it
 * before the ledger (`Failed` / `Interrupted` processing).
 *
 * @param tx - The transaction.
 * @returns A short reason, or `undefined` while it is still in flight.
 */
function deadReason(tx: ApiTransaction): string | undefined {
  const ledgerData = tx.ledgerTransactionData
  // `failure` is typed as the failure enum but comes back as `null` while the
  // transaction is still in flight, so test truthiness: only a real failure
  // string marks the transaction dead.
  if (ledgerData?.failure) {
    return `rejected by the ledger: ${ledgerData.failure}`
  }
  if (ledgerData?.ledgerStatus === 'Expired') {
    return 'Expired'
  }
  // Custody gave up preparing or broadcasting it, so it never reached the ledger.
  const { processing } = tx
  if (processing?.status === 'Failed') {
    return `Custody failed it before the ledger: ${processing.hint}`
  }
  if (processing?.status === 'Interrupted') {
    return `Custody interrupted it (${processing.cause}): ${processing.reason}`
  }
  return undefined
}

/**
 * List an order's transactions, treating a timed-out read as "no answer this
 * time" rather than a failure.
 *
 * @param client - The authenticated Custody client.
 * @param domainId - The Custody domain.
 * @param orderId - The intent/order id.
 * @returns The order's transactions; empty on a timed-out read.
 */
async function listOrderTransactions(
  client: CustodyHttpClient,
  domainId: string,
  orderId: string,
): Promise<readonly ApiTransaction[]> {
  try {
    const collection = await client.get<TransactionsCollection>(
      `/v1/domains/${domainId}/transactions`,
      { 'orderReference.Id': orderId },
    )
    return collection.items
  } catch (error) {
    if (error instanceof CustodyTimeoutError) {
      return []
    }
    throw error
  }
}

/**
 * Extract the on-chain result fields from a confirmed Custody transaction.
 *
 * @param tx - A confirmed Custody API transaction.
 * @returns The XRPL tx hash, plus the MPT issuance ID if the transaction
 *   created one.
 */
function toOnChainResult(tx: ApiTransaction): OnChainResult {
  const ledgerData = tx.ledgerTransactionData
  const txHash = ledgerData?.ledgerTransactionId ?? ''
  const onLedger = ledgerData?.ledgerData
  // Prefer Custody's structured issuance id; fall back to reconstructing it
  // from the signed blob, which stays populated even when `ledgerData` is null.
  const mptIssuanceId =
    (onLedger?.type === 'Xrpl' ? onLedger.tokenData?.issuanceId : undefined) ??
    mptIssuanceIdFromRaw(ledgerData?.rawTransaction)
  return {
    txHash,
    transactionId: tx.id,
    ...(mptIssuanceId !== undefined && { mptIssuanceId }),
  }
}

/** Inputs for {@link pollTransactionOnChain}. */
export interface PollTransactionOptions {
  /** The authenticated Custody client. */
  readonly client: CustodyHttpClient
  /** The Custody domain the intent belongs to. */
  readonly domainId: string
  /** The intent/order ID to find the on-chain transaction for. */
  readonly intentId: string
  /** How long to poll before giving up. */
  readonly timeoutMs: number
  /**
   * Asks the ledger whether a transaction hash is validated. When given, an
   * order whose only attempt Custody marked `Replaced` is checked against the
   * ledger before being waited on any longer: Custody has been seen to mark a
   * transaction that did land as replaced, and the ledger is the authority on
   * what landed.
   */
  readonly isValidatedOnLedger?: (txHash: string) => Promise<boolean>
  /**
   * Set for a transaction whose own result does not say whether it achieved
   * its purpose: a Batch, which succeeds on the ledger even when inner
   * transactions fail. A confirmed transaction is then returned whatever
   * `failure` Custody recorded on it, and the caller reads the outcome from
   * the ledger. Without this, a partly failed Batch would be reported as never
   * confirming, inviting a retry of what already landed.
   */
  readonly outcomeReadFromLedger?: boolean
}

/**
 * Find an attempt Custody marked `Replaced` that the ledger nonetheless
 * validated.
 *
 * @param items - The order's transactions, none of which survives as current.
 * @param isValidated - Asks the ledger whether a hash is validated.
 * @returns The attempt that landed, or `undefined`.
 */
async function landedThoughReplaced(
  items: readonly ApiTransaction[],
  isValidated: (txHash: string) => Promise<boolean>,
): Promise<ApiTransaction | undefined> {
  for (const item of items) {
    const hash = item.ledgerTransactionData?.ledgerTransactionId
    // eslint-disable-next-line no-await-in-loop -- one lookup at a time; an order has one or two attempts
    if (hash !== undefined && hash !== '' && (await isValidated(hash))) {
      return item
    }
  }
  return undefined
}

/** What the order's current attempt amounts to. */
interface Verdict {
  /** Set once the attempt is confirmed on the ledger. */
  readonly result?: OnChainResult
  /** Set when the attempt will never confirm: why. */
  readonly dead?: string
}

/**
 * Decide what the order's current attempt means.
 *
 * @param tx - The current attempt.
 * @param options - The poll options.
 * @returns The on-chain result, the reason it is dead, or neither while in
 * flight.
 */
function settle(tx: ApiTransaction, options: PollTransactionOptions): Verdict {
  const confirmed = tx.ledgerTransactionData?.ledgerStatus === 'Confirmed'
  // Check for a dead outcome *before* honoring `Confirmed`: Custody can mark a
  // transaction `Confirmed` (it reached the ledger) while also recording a
  // `failure` on it. A recorded failure wins, unless the caller reads the
  // outcome from the ledger itself.
  const readFromLedger = confirmed && (options.outcomeReadFromLedger ?? false)
  const dead = readFromLedger ? undefined : deadReason(tx)
  if (dead !== undefined) {
    return { dead }
  }
  return confirmed ? { result: toOnChainResult(tx) } : {}
}

/**
 * Read the order's attempts once and say where it stands.
 *
 * Attempts other than the current one are those Custody marked `Replaced`.
 * When there is no current attempt, or the current one is dead, they are
 * checked against the ledger first: one of them having landed is the order's
 * real outcome, whatever Custody recorded afterwards.
 *
 * @param items - The order's transactions.
 * @param options - The poll options.
 * @returns The on-chain result, or `undefined` while still in flight.
 * @throws {@link IntentValidationError} if the order will never confirm.
 */
async function evaluate(
  items: readonly ApiTransaction[],
  options: PollTransactionOptions,
): Promise<OnChainResult | undefined> {
  const tx = currentTransaction(items)
  const verdict = tx === undefined ? {} : settle(tx, options)
  if (verdict.result !== undefined) {
    return verdict.result
  }
  const check = options.isValidatedOnLedger
  if (check !== undefined && (tx === undefined || verdict.dead !== undefined)) {
    const landed = await landedThoughReplaced(
      items.filter((item) => item !== tx),
      check,
    )
    if (landed !== undefined) {
      return toOnChainResult(landed)
    }
  }
  if (verdict.dead !== undefined) {
    throw new IntentValidationError(
      `Custody transaction for intent ${options.intentId} will not confirm ` +
        `on-chain (${verdict.dead}) — it is terminal. Retry only with a fresh ` +
        `idempotency key.`,
    )
  }
  return undefined
}

/**
 * Poll `GET /v1/domains/{domainId}/transactions?orderReference.Id={intentId}`
 * until the linked on-chain transaction reaches `Confirmed` status, then
 * return its XRPL tx hash and any MPT issuance ID.
 *
 * The Ripple Custody order layer submits the XRPL transaction asynchronously
 * after the intent reaches `Executed`. This function bridges that gap: it waits
 * for ledger confirmation and reads the result directly from the Custody API —
 * no separate XRPL ledger query needed.
 *
 * An order can map to several transactions when Custody resubmits one with a
 * higher fee; the superseded attempt stays listed as `Replaced`. Only the
 * newest surviving attempt is considered, so a replaced attempt is never
 * mistaken for the order's outcome.
 *
 * The wait has three outcomes, mirroring the on-ledger reality:
 * - **Confirmed** — the transaction is on the ledger; its hash is returned.
 * - **Provably dead** — the transaction reached a terminal non-confirmed state
 *   (`Expired`, an on-chain `failure`, or Custody `Failed`/`Interrupted` it
 *   before the ledger). Polling on would only waste the timeout, so this throws
 *   {@link IntentValidationError} at once. It will never apply, so a retry is a
 *   genuinely new attempt and must use a fresh idempotency key.
 * - **Indeterminate** — still in flight when the timeout elapses; returns
 *   `undefined`. The transaction may yet confirm, so a retry must re-drive the
 *   *same* idempotency key rather than start a new attempt.
 *
 * @param options - The client, domain, intent id, and polling timeout.
 * @returns The on-chain result once confirmed, or `undefined` when the timeout
 *   elapses with the transaction still in flight.
 * @throws {@link IntentValidationError} if the transaction reaches a terminal
 *   non-confirmed state (provably dead).
 */
export async function pollTransactionOnChain(
  options: PollTransactionOptions,
): Promise<OnChainResult | undefined> {
  const { client, domainId, intentId, timeoutMs } = options
  const deadline = Date.now() + timeoutMs

  for (let attempt = 0; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- Sequential polling is inherent to waiting for ledger confirmation.
    const items = await listOrderTransactions(client, domainId, intentId)
    // eslint-disable-next-line no-await-in-loop -- Sequential polling is inherent to waiting for ledger confirmation.
    const settled = await evaluate(items, options)
    if (settled !== undefined) {
      return settled
    }

    const remaining = deadline - Date.now()
    if (!(remaining > 0)) {
      return undefined
    }
    // Never sleep past the deadline, so the last read lands on it and the whole
    // budget is used.
    // eslint-disable-next-line no-await-in-loop -- Sequential polling is inherent to waiting for ledger confirmation.
    await sleep(Math.min(pollDelayMs(attempt, POLL_SCHEDULE), remaining))
  }
}

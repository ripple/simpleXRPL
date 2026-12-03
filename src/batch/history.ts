import { SimpleXRPLError } from '../errors.js'
import type { SubmissionHost } from '../pipeline/index.js'
import type { LedgerPort } from '../ports/index.js'
import { readAccountAddress } from '../reads/read-helpers.js'

import { positionOf, recordedBatchOf } from './reads.js'
import type { Position, RecordedBatch } from './reads.js'
import { isRecord } from './results.js'
import type { BatchListParams, BatchListResult } from './types.js'

/** How many Batches `listBatches` returns unless told otherwise. */
const DEFAULT_LIST_LIMIT = 20

/** How many of the account's transactions one `account_tx` request reads. */
const PAGE_SIZE = 200

/** A cursor as `listBatches` hands it out: `<ledger index>:<hash>`. */
const CURSOR_PATTERN = /^(?<ledgerIndex>\d{1,10}):(?<hash>[0-9A-F]{64})$/u

/** The highest ledger index there can be: it is a 32-bit number. */
const MAX_LEDGER_INDEX = 0xffffffff

/**
 * The errors `account_tx` answers with when the newest ledger asked for is
 * outside what the server holds: older than its history (the first two, by API
 * version) or newer than its latest validated ledger.
 */
const RANGE_NOT_HELD: ReadonlySet<unknown> = new Set([
  'lgrIdxsInvalid',
  'invalidLgrRange',
  'lgrIdxMalformed',
])

const NOT_A_CURSOR =
  '`cursor` must be a cursor returned by an earlier `listBatches` call'

/**
 * Write a position as a cursor.
 *
 * @param position - The last transaction read.
 * @returns The cursor.
 */
function toCursor(position: Position): string {
  return `${position.ledgerIndex}:${position.hash.toUpperCase()}`
}

/**
 * Read a cursor back into the position it names.
 *
 * @param cursor - A cursor from an earlier `listBatches` result.
 * @returns The position.
 * @throws {@link SimpleXRPLError} if it is not a cursor this method made.
 */
function fromCursor(cursor: string): Position {
  const groups = CURSOR_PATTERN.exec(cursor)?.groups
  const ledgerIndex = Number(groups?.ledgerIndex)
  if (groups === undefined || ledgerIndex > MAX_LEDGER_INDEX) {
    throw new SimpleXRPLError(`${NOT_A_CURSOR}.`)
  }
  return { ledgerIndex, hash: groups.hash }
}

/**
 * The error for a cursor whose transaction is not in the account's history.
 *
 * @returns The error.
 */
function foreignCursorError(): SimpleXRPLError {
  return new SimpleXRPLError(
    `${NOT_A_CURSOR} for the same account: the transaction it names is not ` +
      "in this account's history.",
  )
}

/** The part of an `account_tx` response the list reads. */
interface AccountTxResponse {
  readonly result: {
    readonly transactions?: readonly unknown[]
    readonly marker?: unknown
  }
}

/**
 * One pass over an account's history, newest first, collecting the validated
 * Batches the account itself submitted.
 *
 * It remembers the last transaction it read, which is where a later pass
 * resumes. A pass resumed from a cursor starts at the cursor's ledger, which
 * is validated and so never changes, and skips what the earlier pass read. The
 * cursor's own transaction is always in that ledger's part of the history, so
 * a pass that does not find it there was given another account's cursor.
 */
class HistoryScan {
  /** The Batches found so far, newest first. */
  public readonly found: RecordedBatch[] = []

  /** The last transaction read. */
  public last: Position | undefined

  /** Whether a page held transactions this pass did not get to. */
  public leftUnread = false

  /** The account whose history this is. */
  public readonly account: string

  private readonly limit: number

  /** The cursor's transaction, until the pass has moved past it. */
  private resumeAfter: Position | undefined

  /**
   * Start a pass.
   *
   * @param account - The account's r-address.
   * @param limit - How many Batches are wanted.
   * @param from - Where an earlier pass stopped, if this one continues it.
   */
  public constructor(account: string, limit: number, from?: Position) {
    this.account = account
    this.limit = limit
    this.last = from
    this.resumeAfter = from
  }

  /**
   * Whether the pass has all the Batches it was asked for.
   *
   * @returns `true` once `limit` Batches are found.
   */
  public get isFull(): boolean {
    return this.found.length >= this.limit
  }

  /**
   * Read one page of the account's history, stopping when the pass is full.
   *
   * @param entries - The page's `transactions`.
   */
  public read(entries: readonly unknown[]): void {
    for (const entry of entries.filter(isRecord)) {
      if (this.isFull) {
        this.leftUnread = true
        return
      }
      const position = positionOf(entry)
      if (!this.wasReadBefore(position)) {
        this.last = position ?? this.last
        this.keepIfOwnBatch(entry)
      }
    }
  }

  /**
   * Check that a pass resumed from a cursor found the cursor's transaction.
   * Call it once the history has been read to its end.
   *
   * @throws {@link SimpleXRPLError} if the cursor's transaction never came up.
   */
  public assertResumed(): void {
    if (this.resumeAfter !== undefined) {
      throw foreignCursorError()
    }
  }

  /**
   * Whether an earlier pass already read this transaction: everything in the
   * cursor's ledger up to and including the cursor's own transaction.
   *
   * @param position - The transaction's position, if the entry has one.
   * @returns `true` while the pass has not moved past the cursor.
   * @throws {@link SimpleXRPLError} if the history moves on to an older ledger
   * before the cursor's transaction comes up.
   */
  private wasReadBefore(position: Position | undefined): boolean {
    const cursor = this.resumeAfter
    if (cursor === undefined) {
      return false
    }
    if (position !== undefined && position.ledgerIndex < cursor.ledgerIndex) {
      throw foreignCursorError()
    }
    if (position?.hash.toUpperCase() === cursor.hash) {
      this.resumeAfter = undefined
    }
    return true
  }

  /**
   * Keep an entry if it is a validated Batch this account submitted. A Batch
   * another account submitted shows up in the history too when it carries one
   * of this account's transactions; those are left out.
   *
   * @param entry - One entry of the page.
   */
  private keepIfOwnBatch(entry: Readonly<Record<string, unknown>>): void {
    const batch = entry.validated === true ? recordedBatchOf(entry) : undefined
    if (batch?.account === this.account) {
      this.found.push(batch)
    }
  }
}

/**
 * Whether an `account_tx` request failed because the server does not hold the
 * newest ledger it was asked to start from.
 *
 * @param error - What the request threw.
 * @returns `true` for one of the server's ledger-range errors.
 */
function isRangeNotHeld(error: unknown): boolean {
  const data: unknown = isRecord(error) ? error.data : undefined
  return isRecord(data) && RANGE_NOT_HELD.has(data.error)
}

/**
 * Request one page of an account's history, newest first.
 *
 * @param ledger - The ledger to read from.
 * @param account - The account's r-address.
 * @param page - Where to read from.
 * @param page.from - Where an earlier pass stopped, if this one continues it.
 * @param page.marker - The previous page's marker, after the first page.
 * @returns The page.
 * @throws {@link SimpleXRPLError} if the server does not hold the cursor's
 * ledger. Any other failure is thrown as it is.
 */
async function requestPage(
  ledger: LedgerPort,
  account: string,
  page: { readonly from?: Position; readonly marker?: unknown },
): Promise<AccountTxResponse['result']> {
  const { from, marker } = page
  try {
    const response = await ledger.request<AccountTxResponse>({
      command: 'account_tx',
      account,
      ledger_index_min: -1,
      ledger_index_max: from?.ledgerIndex ?? -1,
      forward: false,
      limit: PAGE_SIZE,
      ...(marker === undefined ? {} : { marker }),
    })
    return response.result
  } catch (error) {
    if (from === undefined || !isRangeNotHeld(error)) {
      throw error
    }
    throw new SimpleXRPLError(
      `The server does not hold ledger ${from.ledgerIndex}, where \`cursor\` ` +
        'points: it keeps only part of the ledger history, or the cursor ' +
        'came from another network.',
      { cause: error },
    )
  }
}

/**
 * Run a pass over an account's history: read page after page until the pass
 * has the Batches it wants or the history the server holds ends. The ledger
 * cannot filter an account's history by transaction type, so every
 * transaction is read and the Batches picked out; how many requests that takes
 * depends on how much the account has done since its `limit`-th most recent
 * Batch.
 *
 * @param ledger - The ledger to read from.
 * @param scan - The pass.
 * @param from - Where an earlier pass stopped, if this one continues it.
 * @returns Whether history older than what was read remains.
 * @throws {@link SimpleXRPLError} if the pass continues from a cursor the
 * server cannot place: see {@link requestPage} and
 * {@link HistoryScan.assertResumed}.
 */
async function runScan(
  ledger: LedgerPort,
  scan: HistoryScan,
  from?: Position,
): Promise<boolean> {
  let marker: unknown
  do {
    // eslint-disable-next-line no-await-in-loop -- each page needs the previous page's marker
    const page = await requestPage(ledger, scan.account, { from, marker })
    scan.read(page.transactions ?? [])
    ;({ marker } = page)
  } while (marker !== undefined && !scan.isFull)
  if (marker === undefined) {
    scan.assertResumed()
  }
  return marker !== undefined || scan.leftUnread
}

/**
 * Shape what a pass found as the list's result.
 *
 * @param scan - The finished pass.
 * @param olderRemains - Whether history older than what was read remains.
 * @returns The hashes, the summaries, and a cursor when more may exist.
 */
function toListResult(
  scan: HistoryScan,
  olderRemains: boolean,
): BatchListResult {
  const data = scan.found.map(
    ({ hash, mode, result, ledgerIndex, innerCount }) => ({
      hash,
      mode,
      result,
      ledgerIndex,
      innerCount,
    }),
  )
  const batches = data.map((batch) => batch.hash)
  if (!olderRemains || scan.last === undefined) {
    return { batches, data, hasMore: false }
  }
  return { batches, data, hasMore: true, cursor: toCursor(scan.last) }
}

/**
 * List Batches an account submitted, newest first. No signer required.
 *
 * The ledger has no index of an account's Batches, so this reads the account's
 * transactions, newest first, and keeps the Batches. It reads until it has
 * `limit` of them or reaches the oldest transaction the server holds for the
 * account; a server that keeps only part of the ledger history does not hold
 * the oldest ones. If it stopped at `limit` with history left, the result
 * carries a `cursor`: pass it back to read the Batches that come next.
 *
 * @param host - The client the read runs against.
 * @param params - The account (default: the primary signer's account), the
 * most Batches to return (default: 20), and a cursor to continue from.
 * @returns The Batches' hashes and summaries, and a cursor if more may exist.
 * @throws {@link SimpleXRPLError} if `limit` is not a positive whole number,
 * `cursor` is not one this method returned for this account, the server no
 * longer holds the cursor's ledger, or no account is given and there is no
 * primary signer.
 */
export async function listBatches(
  host: SubmissionHost,
  params: BatchListParams = {},
): Promise<BatchListResult> {
  const account = readAccountAddress(host, params.account)
  const limit = params.limit ?? DEFAULT_LIST_LIMIT
  if (!Number.isInteger(limit) || limit < 1) {
    throw new SimpleXRPLError('`limit` must be a positive whole number.')
  }
  const from =
    params.cursor === undefined ? undefined : fromCursor(params.cursor)
  const scan = new HistoryScan(account, limit, from)
  const olderRemains = await runScan(host.ledger, scan, from)
  return toListResult(scan, olderRemains)
}

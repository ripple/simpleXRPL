import type { BatchSubmitRequest } from '../../../domain/index.js'
import { IntentPendingError, IntentValidationError } from '../../../errors.js'
import type { LedgerPort } from '../../../ports/index.js'
import type { RippleCustodyState } from '../construction.js'

import { awaitIntentOnLedger } from './await-on-ledger.js'
import { fetchIntent } from './intent-polling.js'

/** Inputs for {@link assertBatchCanStillLand}. */
export interface BatchViabilityOptions {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState

  /** The Batch's intent id. */
  readonly intentId: string

  /** The submitting account's address. */
  readonly account: string

  /** The ledger connection. */
  readonly ledger: LedgerPort
}

/** The sequence number and expiry a Batch intent states, when it states both. */
interface StatedSequencing {
  readonly sequence: number
  readonly lastLedgerSequence: number
}

/** JSON read without a schema. */
type Loose =
  | { readonly [key: string]: Loose }
  | string
  | number
  | boolean
  | null
  | undefined

/**
 * Read a property of an untyped value.
 *
 * @param value - The value.
 * @param key - The property name.
 * @returns The property, or `undefined` when `value` is not an object.
 */
function field(value: Loose, key: string): Loose {
  return typeof value === 'object' && value !== null ? value[key] : undefined
}

/**
 * Read the outer sequence number and expiry from a Batch intent that states
 * them. A Batch sequenced by Custody states neither.
 *
 * @param intent - The intent entity, as Custody returned it.
 * @returns The stated values, or `undefined`.
 */
function statedSequencing(intent: Loose): StatedSequencing | undefined {
  const operation = field(
    field(field(field(intent, 'details'), 'payload'), 'parameters'),
    'operation',
  )
  const sequencing = field(operation, 'sequencing')
  const sequence = field(sequencing, 'value')
  const lastLedgerSequence = field(operation, 'lastLedgerSequence')
  if (
    field(operation, 'type') !== 'Batch' ||
    field(sequencing, 'type') !== 'AccountSequence' ||
    typeof sequence !== 'number' ||
    typeof lastLedgerSequence !== 'number'
  ) {
    return undefined
  }
  return { sequence, lastLedgerSequence }
}

/**
 * After a wait for a Batch ran out, find out whether waiting longer can help.
 *
 * A Batch that states its own sequence number and expiry is provably dead once
 * the validated ledger has passed that expiry while the account's sequence
 * number is still unused: no ledger can apply it any more. Saying so stops a
 * caller re-driving the same key for a Batch that will never land.
 *
 * Anything short of that proof (the intent cannot be read, the Batch states no
 * expiry, the ledger does not answer, or the sequence number has been used and
 * the Batch may simply not be reported yet) leaves the outcome as pending.
 *
 * @param options - The state, the intent, the account and the ledger.
 * @throws {@link IntentValidationError} if the Batch can no longer land.
 */
export async function assertBatchCanStillLand(
  options: BatchViabilityOptions,
): Promise<void> {
  const { state, intentId, account, ledger } = options
  let stated: StatedSequencing | undefined
  let validated: Loose
  try {
    const intent = await fetchIntent(state.client, state.domainId, intentId)
    // Read loosely: the Batch fields come from a pre-release schema.
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
    stated = statedSequencing(intent as unknown as Loose)
    if (stated === undefined) {
      return
    }
    validated = await ledger.request<Loose>({
      command: 'account_info',
      account,
      ledger_index: 'validated',
    })
  } catch {
    return
  }
  const result = field(validated, 'result')
  const ledgerIndex = field(result, 'ledger_index')
  const sequence = field(field(result, 'account_data'), 'Sequence')
  if (
    typeof ledgerIndex === 'number' &&
    typeof sequence === 'number' &&
    ledgerIndex > stated.lastLedgerSequence &&
    sequence <= stated.sequence
  ) {
    throw new IntentValidationError(
      `The Batch for intent ${intentId} can no longer land: its last ledger ` +
        `(${stated.lastLedgerSequence}) has passed and its sequence number ` +
        'was never used. It is terminal. Retry only with a fresh idempotency ' +
        'key.',
    )
  }
}

/** How many ledgers a co-signed Batch stays submittable for; autofill's own margin. */
const EXPIRY_LEDGERS = 20

/**
 * The last ledger a Batch proposed now may land in.
 *
 * @param ledger - The ledger connection.
 * @returns The current ledger index plus the usual margin, or `undefined`
 * (keeping the autofilled expiry) when the ledger does not say.
 */
export async function freshExpiry(
  ledger: LedgerPort,
): Promise<number | undefined> {
  try {
    const response = await ledger.request<{
      result?: { ledger_current_index?: unknown }
    }>({ command: 'ledger_current' })
    const current = response.result?.ledger_current_index
    return typeof current === 'number' ? current + EXPIRY_LEDGERS : undefined
  } catch {
    return undefined
  }
}

/**
 * Wait for a proposed Batch to land. When the wait runs out, a Batch that
 * can no longer land is reported as such.
 *
 * @param state - The custodian's construction state.
 * @param intentId - The Batch's intent id.
 * @param request - The Batch as it was submitted.
 * @returns The executed intent and the outer transaction's outcome.
 * @throws {@link IntentPendingError} if the Batch is not confirmed in time.
 * @throws {@link IntentValidationError} if it can no longer land.
 */
export async function awaitBatchOnLedger(
  state: RippleCustodyState,
  intentId: string,
  request: BatchSubmitRequest,
): ReturnType<typeof awaitIntentOnLedger> {
  const { context } = request
  try {
    return await awaitIntentOnLedger({
      state,
      intentId,
      ctx: context,
      isBatch: true,
    })
  } catch (error) {
    if (error instanceof IntentPendingError) {
      // Tell a Batch that is merely slow from one that can never land.
      await assertBatchCanStillLand({
        state,
        intentId,
        account: context.account.address,
        ledger: context.ledger,
      })
    }
    throw error
  }
}

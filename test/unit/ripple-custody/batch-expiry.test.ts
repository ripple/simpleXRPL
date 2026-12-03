import type { RippleCustodyState } from '../../../src/custodians/ripple/construction.js'
import { assertBatchCanStillLand } from '../../../src/custodians/ripple/submission/batch-expiry.js'
import { pollTransactionOnChain } from '../../../src/custodians/ripple/submission/transaction-polling.js'
import type { HttpResponse } from '../../../src/custodians/ripple/transport/http-port.js'
import { IntentValidationError } from '../../../src/errors.js'
import type { LedgerPort } from '../../../src/index.js'

import { DOMAIN_ID, intentBody, makeClient, ok, status } from './test-utils.js'

const INTENT_ID = 'intent-1'
const ACCOUNT = 'rSubmitter'
const OUTER_SEQUENCE = 10
const LAST_LEDGER = 620

/**
 * An intent whose Batch states its sequence number and expiry.
 *
 * @param operation - Fields to replace in the Batch operation.
 * @returns The intent response.
 */
function batchIntent(operation: Record<string, unknown> = {}): HttpResponse {
  const body = intentBody(INTENT_ID, 'Executed') as {
    data: { details: { payload: Record<string, unknown> } }
  }
  body.data.details.payload.parameters = {
    type: 'XRPL',
    operation: {
      type: 'Batch',
      sequencing: { type: 'AccountSequence', value: OUTER_SEQUENCE },
      lastLedgerSequence: LAST_LEDGER,
      ...operation,
    },
  }
  return ok(body)
}

/**
 * Run the check against one intent response and one validated account state.
 *
 * @param intent - What Custody returns for the intent.
 * @param validated - The validated ledger index and account sequence, or an
 * error for the ledger to throw.
 * @returns The check's promise.
 */
async function check(
  intent: HttpResponse,
  validated: { ledgerIndex: number; sequence: number } | Error,
): Promise<void> {
  const { client } = makeClient(() => intent)
  const ledger = {
    async request<T>(): Promise<T> {
      if (validated instanceof Error) {
        throw validated
      }
      return {
        result: {
          ledger_index: validated.ledgerIndex,
          account_data: { Sequence: validated.sequence },
        },
      } as T
    },
  } as unknown as LedgerPort
  return assertBatchCanStillLand({
    state: { client, domainId: DOMAIN_ID } as RippleCustodyState,
    intentId: INTENT_ID,
    account: ACCOUNT,
    ledger,
  })
}

describe('assertBatchCanStillLand', () => {
  it('declares a Batch dead once its expiry has passed with its sequence unused', async () => {
    await expect(
      check(batchIntent(), {
        ledgerIndex: LAST_LEDGER + 1,
        sequence: OUTER_SEQUENCE,
      }),
    ).rejects.toThrow(IntentValidationError)
  })

  it.each([
    [
      'the expiry has not passed',
      batchIntent(),
      { ledgerIndex: LAST_LEDGER, sequence: OUTER_SEQUENCE },
    ],
    [
      'the sequence number was used, so the Batch may have landed',
      batchIntent(),
      { ledgerIndex: LAST_LEDGER + 50, sequence: OUTER_SEQUENCE + 1 },
    ],
    [
      'Custody assigns the sequence numbers',
      batchIntent({ sequencing: { type: 'PlatformManaged' } }),
      { ledgerIndex: LAST_LEDGER + 50, sequence: OUTER_SEQUENCE },
    ],
    [
      'the Batch states no expiry',
      batchIntent({ lastLedgerSequence: null }),
      { ledgerIndex: LAST_LEDGER + 50, sequence: OUTER_SEQUENCE },
    ],
    [
      'the intent cannot be read',
      status(500, {}),
      { ledgerIndex: LAST_LEDGER + 50, sequence: OUTER_SEQUENCE },
    ],
    ['the ledger does not answer', batchIntent(), new Error('socket closed')],
  ])('leaves it pending when %s', async (_case, intent, validated) => {
    await expect(check(intent, validated)).resolves.toBeUndefined()
  })
})

describe('pollTransactionOnChain with attempts Custody marked replaced', () => {
  const REPLACED_HASH = 'A'.repeat(64)

  /**
   * One of an order's transactions.
   *
   * @param id - Its id.
   * @param fields - Its processing and ledger data.
   * @returns The transaction.
   */
  const attempt = (
    id: string,
    fields: Record<string, unknown>,
  ): Record<string, unknown> => ({
    id,
    orderReference: { id: INTENT_ID, domainId: DOMAIN_ID },
    registeredAt: `2026-01-01T00:00:0${id}Z`,
    ...fields,
  })
  const replaced = attempt('1', {
    processing: { status: 'Interrupted', cause: 'Replacement' },
    ledgerTransactionData: {
      ledgerStatus: 'Replaced',
      ledgerTransactionId: REPLACED_HASH,
    },
  })
  const failed = attempt('2', {
    processing: { status: 'Failed', hint: 'BroadcastExpired' },
    ledgerTransactionData: null,
  })

  /**
   * Poll once over the given attempts.
   *
   * @param items - The order's transactions.
   * @param validatedHashes - The hashes the ledger reports as validated.
   * @returns The poll's promise.
   */
  async function poll(
    items: ReadonlyArray<Record<string, unknown>>,
    validatedHashes: readonly string[],
  ): ReturnType<typeof pollTransactionOnChain> {
    const { client } = makeClient(() => ok({ count: items.length, items }))
    return pollTransactionOnChain({
      client,
      domainId: DOMAIN_ID,
      intentId: INTENT_ID,
      timeoutMs: 1,
      isValidatedOnLedger: async (hash) => validatedHashes.includes(hash),
    })
  }

  it('returns a replaced attempt that landed, even when a newer attempt died', async () => {
    const result = await poll([replaced, failed], [REPLACED_HASH])

    expect(result?.txHash).toBe(REPLACED_HASH)
  })

  it('still reports the order dead when no replaced attempt landed', async () => {
    await expect(poll([replaced, failed], [])).rejects.toThrow(
      /BroadcastExpired/u,
    )
  })

  it('keeps waiting on a lone replaced attempt the ledger does not have', async () => {
    await expect(poll([replaced], [])).resolves.toBeUndefined()
  })
})

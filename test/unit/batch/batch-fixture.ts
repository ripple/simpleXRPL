import { Wallet, decode, hashes } from 'xrpl'
import type { Batch, SubmitResponse, Transaction, TxResponse } from 'xrpl'

import { LocalSigner, SimpleXRPL } from '../../../src/index.js'
import type {
  Custodian,
  LedgerPort,
  LedgerRequest,
  SimpleXRPLClient,
} from '../../../src/index.js'

/** The ledger index the fake ledger validates every Batch in. */
export const BATCH_LEDGER_INDEX = 500

/** The hash the fake ledger reports for every outer Batch. */
export const OUTER_HASH = 'A'.repeat(64)

/** `lsfRequireAuth | lsfAllowTrustLineClawback`: lets the IOU pre-checks pass. */
const ISSUER_FLAGS = 0x80040000

/** One `autofill` call the fake ledger received. */
export interface AutofillCall {
  readonly transaction: Transaction
  readonly signersCount: number | undefined
}

/**
 * A fake ledger that behaves like xrpld does for a Batch. It records every
 * autofill call, submitted blob and ledger request, in order, and can decode
 * the last submitted transaction.
 */
export interface BatchLedger extends LedgerPort {
  readonly autofills: AutofillCall[]
  readonly submitted: string[]
  readonly requests: LedgerRequest[]
  lastBatch: () => Batch
}

/**
 * Options for {@link batchLedger}.
 *
 * `innerResults` is the result of each inner transaction, by position.
 * `undefined` (the entry, not the array) means the ledger did not apply it.
 * Defaults to every inner transaction succeeding.
 *
 * `innerParents` is the Batch the ledger says applied each inner transaction
 * (`ParentBatchID` in its metadata), by position. Defaults to the outer Batch,
 * which is what xrpld records.
 *
 * `lookupFailure`, when set, is thrown by every inner-transaction lookup.
 */
export interface BatchLedgerOptions {
  readonly lookupFailure?: Error

  /**
   * The `Sponsorship` entry a sponsorship lookup returns. Leave it out for
   * none: the lookup then finds nothing.
   */
  readonly budget?: Record<string, unknown>
  readonly innerResults?: ReadonlyArray<string | undefined>
  readonly innerParents?: ReadonlyArray<string | undefined>
}

/**
 * The error xrpld returns for a transaction that is not in the searched range.
 *
 * @param searchedAll - Whether the server searched the whole range.
 * @returns The error, shaped like the xrpl client's.
 */
export function txnNotFound(searchedAll: boolean | undefined): Error {
  return Object.assign(new Error('Transaction not found.'), {
    data: { error: 'txnNotFound', searched_all: searchedAll },
  })
}

/**
 * Fill a Batch the way xrpld's autofill does: consecutive inner sequences per
 * account (the outer account's start after the outer's own), a zero fee and an
 * empty signing key on every inner transaction, and an outer fee that grows
 * with the number of co-signers.
 *
 * @param batch - The Batch to fill.
 * @param signersCount - The number of co-signers.
 * @returns The filled Batch.
 */
function fillBatch(batch: Batch, signersCount: number): Batch {
  const outerSequence = 10
  const next = new Map<string, number>([[batch.Account, outerSequence + 1]])
  const RawTransactions = batch.RawTransactions.map((raw) => {
    const inner = raw.RawTransaction
    const sequence = next.get(inner.Account) ?? 50
    next.set(inner.Account, sequence + 1)
    return {
      RawTransaction: {
        ...inner,
        Sequence: sequence,
        Fee: '0',
        SigningPubKey: '',
      },
    }
  })
  return {
    ...batch,
    RawTransactions,
    Sequence: outerSequence,
    Fee: String((2 + signersCount + RawTransactions.length) * 10),
    LastLedgerSequence: 600,
  }
}

/**
 * Answer a sponsorship lookup the way xrpld does.
 *
 * @param budget - The `Sponsorship` entry, if there is one.
 * @returns The `ledger_entry` response.
 * @throws The `entryNotFound` error when there is none.
 */
function budgetAnswer(budget: Record<string, unknown> | undefined): {
  result: { node: Record<string, unknown> }
} {
  if (budget === undefined) {
    throw Object.assign(new Error('Requested ledger entry not found.'), {
      data: { error: 'entryNotFound' },
    })
  }
  return { result: { node: budget } }
}

/**
 * Build the fake ledger.
 *
 * @param options - The inner results to report.
 * @returns The ledger.
 */
export function batchLedger(options: BatchLedgerOptions = {}): BatchLedger {
  const autofills: AutofillCall[] = []
  const submitted: string[] = []
  const requests: LedgerRequest[] = []
  const lastBatch = (): Batch =>
    decode(submitted[submitted.length - 1]) as unknown as Batch

  return {
    autofills,
    submitted,
    requests,
    lastBatch,
    async autofill(transaction, signersCount): Promise<Transaction> {
      autofills.push({ transaction, signersCount })
      return transaction.TransactionType === 'Batch'
        ? fillBatch(transaction, signersCount ?? 0)
        : { ...transaction, Sequence: 1, Fee: '12', LastLedgerSequence: 600 }
    },
    submit: async (): Promise<SubmitResponse> =>
      ({ result: {} }) as unknown as SubmitResponse,
    async submitAndWait(blob: string): Promise<TxResponse> {
      submitted.push(blob)
      return {
        result: {
          hash: OUTER_HASH,
          ledger_index: BATCH_LEDGER_INDEX,
          validated: true,
          meta: { TransactionResult: 'tesSUCCESS' },
        },
      } as unknown as TxResponse
    },
    async request<T>(req: LedgerRequest): Promise<T> {
      requests.push(req)
      if (req.command === 'tx') {
        if (options.lookupFailure !== undefined) {
          throw options.lookupFailure
        }
        const index = lastBatch()
          .RawTransactions.map((raw) => hashes.hashSignedTx(raw.RawTransaction))
          .indexOf(String(req.transaction))
        const results = options.innerResults
        const result = results === undefined ? 'tesSUCCESS' : results[index]
        if (result === undefined) {
          throw txnNotFound(true)
        }
        return {
          result: {
            validated: true,
            meta: {
              TransactionResult: result,
              ParentBatchID: options.innerParents?.[index] ?? OUTER_HASH,
            },
          },
        } as unknown as T
      }
      if (req.command === 'account_info') {
        return {
          result: { account_data: { Flags: ISSUER_FLAGS } },
        } as unknown as T
      }
      if (req.command === 'ledger_entry' && 'sponsorship' in req) {
        return budgetAnswer(options.budget) as unknown as T
      }
      // `ledger_entry` for an MPT issuance with nothing outstanding.
      return {
        result: {
          node: {
            Issuer: 'rIssuer',
            AssetScale: 2,
            OutstandingAmount: '0',
            Flags: 0,
          },
        },
      } as unknown as T
    },
  }
}

/**
 * A client over the fake ledger, with its local wallets and their addresses
 * (primary first).
 */
export interface BatchFixture {
  readonly client: SimpleXRPLClient
  readonly ledger: BatchLedger
  readonly wallets: readonly Wallet[]
  readonly addresses: readonly string[]
}

/**
 * Build a client with `signerCount` local accounts (each its own signer), plus
 * any extra signers, over the fake Batch ledger.
 *
 * @param options - The number of local signers, extra signers, inner results.
 * @returns The fixture.
 */
export async function batchClient(
  options: BatchLedgerOptions & {
    signerCount?: number
    extraSigners?: readonly Custodian[]
  } = {},
): Promise<BatchFixture> {
  const ledger = batchLedger(options)
  const wallets = Array.from({ length: options.signerCount ?? 1 }, () =>
    Wallet.generate(),
  )
  const client = await SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    signers: [
      ...wallets.map((wallet) => LocalSigner.fromSeed(wallet.seed as string)),
      ...(options.extraSigners ?? []),
    ],
    ledger,
  })
  return {
    client,
    ledger,
    wallets,
    addresses: wallets.map((wallet) => wallet.classicAddress),
  }
}

/**
 * Await a promise that is expected to reject, and return what it rejected with.
 *
 * @param promise - The promise.
 * @returns The rejection reason, or `undefined` if it resolved.
 */
export async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

/**
 * Sort strings without mutating the input.
 *
 * @param values - The strings.
 * @returns A sorted copy.
 */
export function sorted(values: readonly string[]): string[] {
  return Array.from(values).sort((left, right) => left.localeCompare(right))
}

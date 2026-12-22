import { Wallet, decode } from 'xrpl'
import type { SubmitResponse, Transaction, TxResponse } from 'xrpl'

import { LocalSigner, SimpleXRPL } from '../../../src/index.js'
import type {
  Custodian,
  LedgerPort,
  LedgerRequest,
  SimpleXRPLClient,
} from '../../../src/index.js'
import { entryNotFound } from '../helpers/entry-not-found.js'

/** A ledger response, as a handler gives it. */
export type LedgerAnswer = Readonly<Record<string, unknown>> | undefined

/** Answers one ledger request; `undefined` means "not found". */
export interface RequestHandler {
  (request: LedgerRequest): LedgerAnswer
}

/** A client over a scripted ledger, recording what reaches it. */
export interface SponsorshipFixture {
  readonly client: SimpleXRPLClient
  readonly wallets: readonly Wallet[]

  /** Each `autofill` call's transaction and extra-signer counts. */
  readonly autofilled: Array<{
    tx: Transaction
    signersCount?: number
  }>

  /** Each submitted transaction, decoded. */
  readonly submitted: Array<Record<string, unknown>>

  /** Each ledger request. */
  readonly requests: LedgerRequest[]
}

/**
 * The `Sponsorship` ledger entry a fixture's `ledger_entry` can return.
 *
 * @param fields - The entry's fields, over defaults.
 * @returns The entry.
 */
export function budgetEntry(
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    LedgerEntryType: 'Sponsorship',
    Flags: 0,
    index: 'AB'.repeat(32),
    FeeAmount: '1000000',
    RemainingOwnerCount: 5,
    ...fields,
  }
}

/**
 * Build a client with local signers over a ledger whose requests a handler
 * answers. Autofill stamps a 12-drop fee; submission succeeds.
 *
 * @param options - The handler and the number of local signers.
 * @param options.handler - Answers ledger requests (default: nothing found).
 * @param options.signerCount - How many local signers (default 2).
 * @param options.extraSigners - Other signers to add after them.
 * @returns The fixture.
 */
export async function sponsorshipClient(options?: {
  handler?: RequestHandler
  signerCount?: number
  extraSigners?: readonly Custodian[]
}): Promise<SponsorshipFixture> {
  const handler = options?.handler ?? ((): LedgerAnswer => undefined)
  const autofilled: SponsorshipFixture['autofilled'] = []
  const submitted: Array<Record<string, unknown>> = []
  const requests: LedgerRequest[] = []
  const ledger: LedgerPort = {
    async autofill(tx, signersCount) {
      autofilled.push({ tx, signersCount })
      const filled = { ...tx, Sequence: 1, Fee: '12', LastLedgerSequence: 100 }
      if (filled.TransactionType !== 'Batch') {
        return filled
      }
      // Like xrpld: inner sequences after the outer's, no fee, no key.
      return {
        ...filled,
        RawTransactions: filled.RawTransactions.map((raw, index) => ({
          RawTransaction: {
            ...raw.RawTransaction,
            Sequence: index + 2,
            Fee: '0',
            SigningPubKey: '',
          },
        })),
      }
    },
    submit: async (): Promise<SubmitResponse> =>
      ({ result: {} }) as unknown as SubmitResponse,
    async submitAndWait(blob: string): Promise<TxResponse> {
      submitted.push(decode(blob))
      return {
        result: { hash: 'HASH', meta: { TransactionResult: 'tesSUCCESS' } },
      } as unknown as TxResponse
    },
    async request<T>(request: LedgerRequest): Promise<T> {
      requests.push(request)
      const answer = handler(request)
      if (answer === undefined) {
        throw entryNotFound()
      }
      return answer as T
    },
  }
  const wallets = Array.from({ length: options?.signerCount ?? 2 }, () =>
    Wallet.generate(),
  )
  const client = await SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    signers: [
      ...wallets.map((wallet) => LocalSigner.fromSeed(wallet.seed as string)),
      ...(options?.extraSigners ?? []),
    ],
    ledger,
  })
  return { client, wallets, autofilled, submitted, requests }
}

/**
 * A handler that answers `ledger_entry` for a sponsorship with a budget.
 *
 * @param budget - The entry to return.
 * @returns The handler.
 */
export function withBudget(budget: Record<string, unknown>): RequestHandler {
  return (request) => {
    if (request.command === 'ledger_entry' && 'sponsorship' in request) {
      return { result: { node: budget } }
    }
    return undefined
  }
}

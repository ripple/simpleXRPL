import { Wallet, decode, decodeAccountID, loadMptCrypto } from 'xrpl'
import type { SubmitResponse, Transaction, TxResponse } from 'xrpl'

import { LocalSigner, SimpleXRPL, mpt } from '../../../src/index.js'
import type {
  Amount,
  ConfidentialKeyCredentials,
  Custodian,
  LedgerPort,
  LedgerRequest,
  SimpleXRPLClient,
} from '../../../src/index.js'

/** `lsfMPTLocked` on a holder's `MPToken`. */
const LSF_MPT_LOCKED = 0x0001

/**
 * A fully capable issuance: canLock, canEscrow, canTrade, canTransfer and
 * canClawback.
 */
export const CAPABLE_FLAGS = 0x007a

/** `lsfMPTCanHoldConfidentialBalance`. */
export const CONFIDENTIAL_FLAG = 0x0080

/** The validated ledger index the fake ledger reports. */
export const LEDGER_INDEX = 4200

/** The sequence the fake ledger reports for every account. */
export const ACCOUNT_SEQUENCE = 77

/** A mutable `MPTokenIssuance`, as the fake ledger stores it. */
export interface IssuanceState {
  Issuer: string
  Flags: number
  AssetScale: number
  OutstandingAmount: string
  TransferFee?: number
  IssuerEncryptionKey?: string
  AuditorEncryptionKey?: string
  ConfidentialOutstandingAmount?: string
}

/** A mutable `MPToken`, as the fake ledger stores it. */
export interface HoldingState {
  MPTokenIssuanceID: string
  Flags: number
  MPTAmount?: string
  HolderEncryptionKey?: string
  ConfidentialBalanceSpending?: string
  ConfidentialBalanceInbox?: string
  ConfidentialBalanceVersion?: number
  IssuerEncryptedBalance?: string
  AuditorEncryptedBalance?: string
}

/**
 * A fake ledger holding one token and its holders, plus what it was sent.
 * Setting `issuance` to `undefined` makes the token not exist.
 */
export interface ConfidentialLedger extends LedgerPort {
  issuance: IssuanceState | undefined

  /** Holdings by holder r-address. */
  readonly holdings: Map<string, HoldingState>

  /** Every submitted transaction, decoded, in order. */
  readonly submitted: Transaction[]

  /** Every ledger request, in order. */
  readonly requests: LedgerRequest[]

  /** The co-signer count of each Batch autofilled, in order. */
  readonly batchSignersCounts: Array<number | undefined>

  /** The `Sponsorship` entry a sponsorship lookup returns; none by default. */
  budget?: Record<string, unknown>

  /** Runs after each submission, to move the fake state forward or fail. */
  onSubmit?: (transaction: Transaction) => Promise<void> | void

  /** Called with every request before it is answered; may throw to fail it. */
  onRequest?: (request: LedgerRequest) => void
}

/** The parties of a confidential-token test. */
export interface ConfidentialWorld {
  readonly client: SimpleXRPLClient
  readonly ledger: ConfidentialLedger
  readonly mptIssuanceId: string
  readonly issuer: string
  readonly alice: string
  readonly bob: string
  readonly keys: {
    readonly issuer: ConfidentialKeyCredentials
    readonly alice: ConfidentialKeyCredentials
    readonly bob: ConfidentialKeyCredentials
  }

  /** An MPT amount of the world's token, in display units (scale 2). */
  amount: (value: string) => Amount
}

/**
 * The error xrpld returns for a ledger object that does not exist.
 *
 * @returns The error.
 */
function entryNotFound(): Error {
  return Object.assign(new Error('Requested ledger entry not found.'), {
    data: { error: 'entryNotFound' },
  })
}

/**
 * Answer a `ledger_entry` request from the fake state.
 *
 * @param ledger - The fake ledger.
 * @param request - The request.
 * @returns The response.
 * @throws If the entry does not exist.
 */
function ledgerEntry(
  ledger: ConfidentialLedger,
  request: LedgerRequest,
): { result: { node: IssuanceState | HoldingState } } {
  if (request.sponsorship !== undefined) {
    if (ledger.budget === undefined) {
      throw entryNotFound()
    }
    return { result: { node: ledger.budget as unknown as HoldingState } }
  }
  if (request.mpt_issuance !== undefined) {
    if (ledger.issuance === undefined) {
      throw entryNotFound()
    }
    return { result: { node: ledger.issuance } }
  }
  const query = request.mptoken as { account: string }
  const holding = ledger.holdings.get(query.account)
  if (holding === undefined) {
    throw entryNotFound()
  }
  return { result: { node: holding } }
}

/**
 * Build the fake ledger for one token.
 *
 * @param mptIssuanceId - The token's issuance id.
 * @returns The ledger.
 */
function confidentialLedger(mptIssuanceId: string): ConfidentialLedger {
  const ledger: ConfidentialLedger = {
    issuance: undefined,
    holdings: new Map(),
    submitted: [],
    requests: [],
    batchSignersCounts: [],
    // Like xrpld's autofill: a sequence already on the transaction is kept.
    async autofill(tx: Transaction, signersCount): Promise<Transaction> {
      const filled = {
        Sequence: ACCOUNT_SEQUENCE,
        Fee: '120',
        LastLedgerSequence: LEDGER_INDEX + 20,
        ...tx,
      }
      if (filled.TransactionType !== 'Batch') {
        return filled
      }
      ledger.batchSignersCounts.push(signersCount)
      return {
        ...filled,
        RawTransactions: filled.RawTransactions.map((raw) => ({
          RawTransaction: { SigningPubKey: '', ...raw.RawTransaction },
        })),
      }
    },
    submit: async (): Promise<SubmitResponse> =>
      ({ result: {} }) as unknown as SubmitResponse,
    async submitAndWait(blob: string): Promise<TxResponse> {
      const transaction = decode(blob) as unknown as Transaction
      ledger.submitted.push(transaction)
      await ledger.onSubmit?.(transaction)
      const meta: Record<string, unknown> = { TransactionResult: 'tesSUCCESS' }
      if (transaction.TransactionType === 'MPTokenIssuanceCreate') {
        meta.mpt_issuance_id = mptIssuanceId
      }
      const hash = `${ledger.submitted.length}`.padStart(64, '0')
      return { result: { hash, meta } } as unknown as TxResponse
    },
    async request<T>(request: LedgerRequest): Promise<T> {
      ledger.requests.push(request)
      ledger.onRequest?.(request)
      switch (request.command) {
        case 'ledger_entry':
          return ledgerEntry(ledger, request) as T
        case 'account_info':
          return {
            result: { account_data: { Sequence: ACCOUNT_SEQUENCE } },
          } as T
        case 'ledger':
          return { result: { ledger_index: LEDGER_INDEX } } as T
        case 'tx':
          // An inner transaction of the Batch submitted last, applied by it.
          return {
            result: {
              validated: true,
              meta: {
                TransactionResult: 'tesSUCCESS',
                ParentBatchID: `${ledger.submitted.length}`.padStart(64, '0'),
              },
            },
          } as T
        case 'account_objects':
          return {
            result: {
              account_objects: [
                ledger.holdings.get(request.account as string),
              ].filter((node) => node !== undefined),
            },
          } as T
        default:
          return {} as T
      }
    },
  }
  return ledger
}

/**
 * Encrypt an amount under a public key, as the ledger stores balances.
 *
 * @param amount - The amount, in base units.
 * @param publicKey - The key to encrypt under.
 * @returns The ciphertext (hex).
 */
export async function encrypt(
  amount: bigint,
  publicKey: string,
): Promise<string> {
  const crypto = await loadMptCrypto()
  return crypto.encryptAmount(
    amount,
    publicKey,
    await crypto.generateBlindingFactor(),
  )
}

/**
 * Options for {@link confidentialWorld}: an auditor public key to register on
 * the issuance, and signers to add to the three local ones.
 */
export interface WorldOptions {
  readonly auditorEncryptionKey?: string

  /** Extra signers to register alongside the three local ones. */
  readonly extraSigners?: readonly Custodian[]
}

/**
 * Build a client with a local issuer, alice and bob, each with a confidential
 * key bound, over a fake ledger holding one confidential token that alice and
 * bob both hold publicly.
 *
 * @param options - An auditor key and extra signers.
 * @returns The world.
 */
export async function confidentialWorld(
  options: WorldOptions = {},
): Promise<ConfidentialWorld> {
  const wallets = [Wallet.generate(), Wallet.generate(), Wallet.generate()]
  const [issuer, alice, bob] = wallets.map((wallet) => wallet.classicAddress)
  const accountId = Buffer.from(decodeAccountID(issuer)).toString('hex')
  const mptIssuanceId = `0000004D${accountId}`.toUpperCase()
  const ledger = confidentialLedger(mptIssuanceId)
  const client = await SimpleXRPL.init({
    xrpldUrl: 'wss://x.invalid',
    signers: [
      ...wallets.map((wallet) => LocalSigner.fromSeed(wallet.seed as string)),
      ...(options.extraSigners ?? []),
    ],
    ledger,
  })
  const keys = {
    issuer: await client.account.createConfidentialKey({ account: issuer }),
    alice: await client.account.createConfidentialKey({ account: alice }),
    bob: await client.account.createConfidentialKey({ account: bob }),
  }
  ledger.issuance = {
    Issuer: issuer,

    Flags: CAPABLE_FLAGS | CONFIDENTIAL_FLAG,
    AssetScale: 2,
    OutstandingAmount: '0',
    IssuerEncryptionKey: keys.issuer.publicKey,
    AuditorEncryptionKey: options.auditorEncryptionKey,
  }
  for (const holder of [alice, bob]) {
    ledger.holdings.set(holder, {
      MPTokenIssuanceID: mptIssuanceId,
      Flags: 0,
      MPTAmount: '100000',
    })
  }
  return {
    client,
    ledger,
    mptIssuanceId,
    issuer,
    alice,
    bob,
    keys,
    amount: (value: string): Amount => ({
      asset: mpt(mptIssuanceId, 2),
      value,
    }),
  }
}

/** A holder's confidential balance to put on the fake ledger, in base units. */
export interface ConfidentialBalances {
  readonly spending: bigint
  readonly inbox: bigint

  /** Whether the holder is locked (default `false`). */
  readonly locked?: boolean

  /** The holder's public key; defaults to the key bound for the holder. */
  readonly publicKey?: string
}

/**
 * Give a holder a confidential balance on the fake ledger, with every
 * ciphertext really encrypted so proofs can be built against it, and count it
 * in the issuance's confidential total.
 *
 * @param world - The world.
 * @param holder - The holder's r-address.
 * @param balances - The spendable and inbox amounts.
 */
export async function setConfidentialBalance(
  world: ConfidentialWorld,
  holder: string,
  balances: ConfidentialBalances,
): Promise<void> {
  const issuance = world.ledger.issuance as IssuanceState
  const publicKey =
    balances.publicKey ?? world.client.confidentialKeys.publicKey(holder)
  if (publicKey === undefined) {
    throw new Error(`No confidential key for ${holder}`)
  }
  const total = balances.spending + balances.inbox
  world.ledger.holdings.set(holder, {
    MPTokenIssuanceID: world.mptIssuanceId,
    Flags: (balances.locked ?? false) ? LSF_MPT_LOCKED : 0,
    MPTAmount: '100000',
    HolderEncryptionKey: publicKey,
    ConfidentialBalanceSpending: await encrypt(balances.spending, publicKey),
    ConfidentialBalanceInbox: await encrypt(balances.inbox, publicKey),
    ConfidentialBalanceVersion: 3,
    IssuerEncryptedBalance: await encrypt(
      total,
      issuance.IssuerEncryptionKey as string,
    ),
    AuditorEncryptedBalance:
      issuance.AuditorEncryptionKey === undefined
        ? undefined
        : await encrypt(total, issuance.AuditorEncryptionKey),
  })
  issuance.ConfidentialOutstandingAmount = (
    BigInt(issuance.ConfidentialOutstandingAmount ?? '0') + total
  ).toString()
}

/**
 * Make the fake ledger apply a merge the way xrpld does: when a
 * `ConfidentialMPTMergeInbox` is submitted, the holder's inbox moves into its
 * spendable balance and the version goes up.
 *
 * @param world - The world.
 * @param holder - The holder's r-address.
 * @param balances - The holder's balances before the merge.
 */
export function applyMergesFor(
  world: ConfidentialWorld,
  holder: string,
  balances: ConfidentialBalances,
): void {
  // eslint-disable-next-line no-param-reassign -- the fixture's hook is set per test
  world.ledger.onSubmit = async (transaction): Promise<void> => {
    if (transaction.TransactionType !== 'ConfidentialMPTMergeInbox') {
      return
    }
    const holding = world.ledger.holdings.get(holder) as HoldingState
    const publicKey = holding.HolderEncryptionKey as string
    holding.ConfidentialBalanceSpending = await encrypt(
      balances.spending + balances.inbox,
      publicKey,
    )
    holding.ConfidentialBalanceInbox = await encrypt(BigInt(0), publicKey)
    holding.ConfidentialBalanceVersion =
      (holding.ConfidentialBalanceVersion ?? 0) + 1
  }
}

/**
 * Wait for an operation that is expected to fail and hand back what it threw.
 *
 * @param operation - The operation.
 * @returns The error it rejected with.
 * @throws If the operation succeeds.
 */
export async function failureOf(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation
  } catch (error) {
    return error
  }
  throw new Error('Expected the operation to fail, and it succeeded.')
}

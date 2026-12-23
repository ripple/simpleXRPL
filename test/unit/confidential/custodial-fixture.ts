import { GlobalFlags, Wallet, deriveConfidentialKeypair } from 'xrpl'
import type { Batch, Transaction } from 'xrpl'

import type {
  Account,
  BatchRequestOperation,
  BatchSubmitRequest,
  ConfidentialOperation,
  ConfidentialPlacement,
  ConfidentialSubmission,
  ConfidentialSubmitRequest,
  Custodian,
  LedgerRequest,
  SignerBuiltOperation,
  SubmissionContext,
  SubmissionResult,
} from '../../../src/index.js'

import {
  confidentialWorld,
  setConfidentialBalance,
} from './confidential-fixture.js'
import type {
  ConfidentialWorld,
  IssuanceState,
} from './confidential-fixture.js'

// The key the signer holds for its account, as the ledger shows it.
export const SIGNER_KEY = deriveConfidentialKeypair().publicKey
export const OTHER_KEY = deriveConfidentialKeypair().publicKey
export const HASH = /^[0-9A-F]{64}$/u

/** A signer that keeps its account's confidential key, as Ripple Custody does. */
export interface KeyHoldingSigner extends Custodian {
  readonly address: string

  /** The key it holds; `undefined` until one is provisioned. */
  key: string | undefined

  /** Every confidential operation it was handed, in order. */
  readonly confidential: ConfidentialSubmitRequest[]

  /** Every other transaction it was handed, in order. */
  readonly plain: Array<{ tx: Transaction; ctx: SubmissionContext }>

  /** How many keys it was asked to provision. */
  provisioned: number

  /** What the ledger records for the next confidential operation. */
  landed?: Partial<Transaction>

  /** Thrown for every operation the signer is asked whether it can carry. */
  refusal?: Error

  /** Every operation it was asked about, with where it was headed. */
  readonly checked: Array<{
    operation: ConfidentialOperation
    placement?: ConfidentialPlacement
  }>

  /** Every Batch it was handed to build and submit, in order. */
  readonly batches: BatchSubmitRequest[]
}

/** The hash the signer reports for a Batch it submitted. */
export const BATCH_HASH = '0'.repeat(64)

/**
 * Build a signer that holds its account's confidential key and builds the
 * confidential transactions itself.
 *
 * @param key - The key it starts with, if any.
 * @returns The signer.
 */
export function keyHoldingSigner(key?: string): KeyHoldingSigner {
  const address = Wallet.generate().classicAddress
  let count = 0
  const nextHash = (): string => {
    count += 1
    return `${count}`.padStart(64, 'A')
  }
  const notImplemented = async (): Promise<never> => {
    throw new Error('not implemented in tests')
  }
  const signer: KeyHoldingSigner = {
    kind: 'ripple-custody',
    address,
    key,
    confidential: [],
    plain: [],
    provisioned: 0,
    primary: { address },
    capabilities: () => ({ nativeOps: new Set(), allowRaw: true }),
    listAccounts: async (): Promise<Account[]> => [
      { address, custodianRef: 'acc-1', ledgerId: 'xrpl-1', signer },
    ],
    sign: notImplemented,
    submitAsync: notImplemented,
    async submitAndWait(tx, ctx): Promise<SubmissionResult> {
      signer.plain.push({ tx, ctx })
      return {
        source: 'custody',
        response: {},
        intent: undefined,
        intentId: `intent-${signer.plain.length}`,
        txHash: nextHash(),
      }
    },
    async submitConfidential(request): Promise<ConfidentialSubmission> {
      signer.confidential.push(request)
      return {
        result: {
          source: 'custody',
          response: {},
          intent: undefined,
          intentId: `intent-${signer.confidential.length}`,
          txHash: nextHash(),
        },
        transaction: signer.landed as Transaction | undefined,
      }
    },
    checked: [],
    batches: [],
    checkConfidential(operation, placement): void {
      signer.checked.push({ operation, placement })
      if (signer.refusal !== undefined) {
        throw signer.refusal
      }
    },
    async submitBatch(request): Promise<SubmissionResult> {
      signer.batches.push(request)
      return {
        source: 'custody',
        response: {},
        intent: undefined,
        intentId: `batch-${signer.batches.length}`,
        txHash: BATCH_HASH,
      }
    },
    // Present so a Batch another account submits gets as far as assembly.
    signBatch: notImplemented,
    confidentialPublicKey: async () => signer.key,
    async provisionConfidentialKey(): Promise<string> {
      signer.provisioned += 1
      signer.key ??= SIGNER_KEY
      return signer.key
    },
  }
  return signer
}

/** A world with a fourth account whose signer holds its confidential key. */
export interface CustodialWorld extends ConfidentialWorld {
  readonly signer: KeyHoldingSigner
  readonly custodial: string
}

/**
 * Build a world whose extra account holds the token, with its confidential
 * key held by the signer.
 *
 * @param key - The key the signer holds; pass `null` for none yet.
 * @returns The world.
 */
export async function custodialWorld(
  key: string | null = SIGNER_KEY,
): Promise<CustodialWorld> {
  const signer = keyHoldingSigner(key ?? undefined)
  const world = await confidentialWorld({ extraSigners: [signer] })
  world.ledger.holdings.set(signer.address, {
    MPTokenIssuanceID: world.mptIssuanceId,
    Flags: 0,
    MPTAmount: '100000',
  })
  return { ...world, signer, custodial: signer.address }
}

/**
 * Give the custodial holder a confidential balance. The amounts do not
 * matter: this client cannot read them.
 *
 * @param world - The world.
 * @param options - Overrides.
 * @param options.inbox - Whether the ledger has an inbox value (default yes).
 * @param options.publicKey - The registered key (default the signer's).
 */
export async function setCustodialBalance(
  world: CustodialWorld,
  options: { inbox?: boolean; publicKey?: string } = {},
): Promise<void> {
  await setConfidentialBalance(world, world.custodial, {
    spending: BigInt(500),
    inbox: BigInt(200),
    publicKey: options.publicKey ?? SIGNER_KEY,
  })
  if (options.inbox === false) {
    const holding = world.ledger.holdings.get(world.custodial)
    delete holding?.ConfidentialBalanceInbox
  }
}

/**
 * Make the signer's account the token's issuer, with its key registered.
 *
 * @param world - The world.
 */
export function makeCustodialIssuer(world: CustodialWorld): void {
  const issuance = world.ledger.issuance as IssuanceState
  issuance.Issuer = world.custodial
  issuance.IssuerEncryptionKey = SIGNER_KEY
  world.ledger.holdings.delete(world.custodial)
}

/** The XRPL transaction each confidential operation lands as. */
const LANDED_TYPES = {
  convert: 'ConfidentialMPTConvert',
  convertBack: 'ConfidentialMPTConvertBack',
  mergeInbox: 'ConfidentialMPTMergeInbox',
  send: 'ConfidentialMPTSend',
  clawback: 'ConfidentialMPTClawback',
} as const

/**
 * Whether an operation handed to the signer is one it builds itself.
 *
 * @param operation - The operation.
 * @returns `true` for a confidential operation.
 */
function isSignerBuilt(
  operation: BatchRequestOperation,
): operation is SignerBuiltOperation {
  return 'signerBuilt' in operation
}

/**
 * The inner transaction a signer would put on the ledger for one operation
 * of a Batch: the transaction it was given, or the one it built for a
 * confidential operation, without the proof (which nothing here reads).
 *
 * @param described - The operation as the signer was handed it.
 * @returns The fields of the landed inner transaction.
 */
function landedInner(
  described: BatchRequestOperation,
): Record<string, unknown> {
  if (!isSignerBuilt(described)) {
    return { ...described }
  }
  const operation = described.signerBuilt
  return {
    TransactionType: LANDED_TYPES[operation.operation],
    Account: operation.account,
    Flags: GlobalFlags.tfInnerBatchTxn,
    MPTokenIssuanceID: operation.mptIssuanceID,
    ...('amount' in operation && operation.operation !== 'send'
      ? { MPTAmount: operation.amount.toString() }
      : {}),
    ...(operation.operation === 'send'
      ? { Destination: operation.destination, ZKProof: 'AB' }
      : {}),
    ...(described.ticketSequence === undefined
      ? {}
      : { TicketSequence: described.ticketSequence }),
  }
}

/**
 * Make the world's ledger report the Batch the signer was last handed as
 * validated, with the sequence numbers a backend would have assigned.
 *
 * @param world - The world.
 * @param tamper - Changes the landed inner transactions, to stand in for a
 *   Batch that is not the one described.
 */
export function landBatches(
  world: CustodialWorld,
  tamper?: (inners: Array<Record<string, unknown>>) => void,
): void {
  const { ledger, signer } = world
  const answer = ledger.request.bind(ledger)
  const landedRequest = async <T>(request: LedgerRequest): Promise<T> => {
    if (request.command !== 'tx' || request.transaction !== BATCH_HASH) {
      return answer<T>(request)
    }
    const { batch, operations } = signer.batches[signer.batches.length - 1]
    const inners = (
      operations ?? batch.RawTransactions.map((raw) => raw.RawTransaction)
    ).map(landedInner)
    tamper?.(inners)
    const landed = {
      ...batch,
      Sequence: 20,
      Fee: '40',
      SigningPubKey: 'ED00',
      RawTransactions: inners.map((inner, index) => ({
        RawTransaction: {
          ...inner,
          Sequence: 21 + index,
          Fee: '0',
          SigningPubKey: '',
        },
      })),
    } as unknown as Batch
    return {
      result: {
        validated: true,
        hash: BATCH_HASH,
        ledger_index: 700,
        tx_json: landed,
        meta: { TransactionResult: 'tesSUCCESS' },
      },
    } as unknown as T
  }
  Object.assign(ledger, { request: landedRequest })
}

import { BatchFlags, GlobalFlags } from 'xrpl'
import type { Batch } from 'xrpl'

import type { PartyRefs } from '../../../domain/index.js'
import {
  IntentValidationError,
  SignerCapabilityError,
} from '../../../errors.js'
import type { components } from '../../../generated/custody.js'

import { toBatchSendOperation, usesConfidentialFields } from './confidential.js'
import type { BatchSendDetail } from './confidential.js'
import { toSponsorshipParams } from './sponsorship.js'
import { NATIVE_XRPL_TRANSACTORS, txToOperation } from './xrpl-operations.js'

type BatchOperation = components['schemas']['Core_XrplOperation_Batch']
type BatchEntry = components['schemas']['Core_BatchEntry']
type BatchInnerOperation = components['schemas']['Core_BatchInnerOperation']
type XrplOperation = components['schemas']['Core_XrplOperation']
type ExecutionMode = components['schemas']['Core_Xrpl_BatchExecutionMode']
type CustodyBatchSigner = components['schemas']['Core_BatchSigner']

/** An inner transaction as a Batch carries it. */
type InnerTransaction = Batch['RawTransactions'][number]['RawTransaction']

/** Custody's name for the mode each outer-transaction flag selects. */
const EXECUTION_MODES: ReadonlyArray<readonly [number, ExecutionMode]> = [
  [BatchFlags.tfAllOrNothing, 'AllOrNothing'],
  [BatchFlags.tfOnlyOne, 'OnlyOne'],
  [BatchFlags.tfUntilFailure, 'UntilFailure'],
  [BatchFlags.tfIndependent, 'Independent'],
]

/**
 * Fields an inner transaction can carry that a Custody Batch entry has no slot
 * for. On a standalone transaction order the first two travel beside the
 * operation; inside a Batch nothing does. A ticket is stated only for a
 * confidential transfer, whose proof is bound to it.
 */
const UNREPRESENTABLE_INNER_FIELDS = [
  'Memos',
  'SourceTag',
  'Delegate',
  'Counterparty',
  'TicketSequence',
] as const

/** Fields a confidential transfer can carry that its Batch entry cannot. */
const UNREPRESENTABLE_SEND_FIELDS = [
  'Memos',
  'SourceTag',
  'Delegate',
  'DestinationTag',
  'CredentialIDs',
] as const

/**
 * Refuse an inner transaction that sets a field its Batch entry cannot carry.
 *
 * @param inner - The inner transaction.
 * @param fields - The fields the entry has no slot for.
 * @throws {@link SignerCapabilityError} naming the first such field.
 */
function assertRepresentable(
  inner: InnerTransaction,
  fields: readonly string[],
): void {
  for (const field of fields) {
    if (Reflect.get(inner, field) !== undefined) {
      throw new SignerCapabilityError(
        `Ripple Custody cannot carry ${inner.TransactionType}.${field} ` +
          'inside a Batch.',
      )
    }
  }
}

/**
 * Read a Batch's mode from its flags.
 *
 * @param batch - The outer Batch.
 * @returns Custody's execution mode.
 * @throws {@link IntentValidationError} unless exactly one mode flag is set.
 */
export function executionModeOf(batch: Batch): ExecutionMode {
  const flags = typeof batch.Flags === 'number' ? batch.Flags : 0
  const modes = EXECUTION_MODES.filter(
    // eslint-disable-next-line no-bitwise -- reading ledger flag bits
    ([bit]) => (flags & bit) !== 0,
  ).map(([, mode]) => mode)
  if (modes.length !== 1) {
    throw new IntentValidationError(
      'A Batch must set exactly one mode flag (all-or-nothing, only-one, ' +
        'until-failure or independent).',
    )
  }
  return modes[0]
}

/**
 * Re-type a standalone Custody operation as a Batch entry's operation. The two
 * schemas are separate, so each native type is listed for the compiler to
 * check, and the one that differs is completed here.
 *
 * @param operation - The standalone operation.
 * @returns The same operation as a Batch entry carries it, or `undefined` for
 * an operation type a Batch entry cannot hold.
 */
// eslint-disable-next-line complexity -- one case per native operation type
function asBatchInnerOperation(
  operation: XrplOperation,
): BatchInnerOperation | undefined {
  // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- other operation types fall to `default`, by design
  switch (operation.type) {
    case 'AccountSet':
    case 'Clawback':
    case 'DepositPreauth':
    case 'EscrowFinish':
    case 'MPTokenAuthorize':
    case 'MPTokenIssuanceCreate':
    case 'MPTokenIssuanceDestroy':
    case 'OfferCreate':
    case 'Payment':
    case 'TrustSet':
      return operation
    case 'MPTokenIssuanceSet':
      // Required inside a Batch. Custody fills a missing list in as empty,
      // which would leave the signed request different from the one it reads.
      return { ...operation, mutableFlags: operation.mutableFlags ?? [] }
    default:
      return undefined
  }
}

/**
 * Map one inner transaction to the operation of a Custody Batch entry.
 *
 * Custody builds the inner transaction itself from this operation, so anything
 * the operation cannot express would be left out of what is signed. Such
 * transactions are refused instead; there is no raw-signing fallback inside a
 * Batch.
 *
 * A confidential transfer is the exception: Custody computed its proof ahead
 * of the Batch, and the entry passes the built transaction's fields back.
 *
 * @param inner - The inner transaction (carrying the inner-Batch flag).
 * @param refs - The Custody references its addresses were resolved from.
 * @param send - For a confidential transfer Custody built for this Batch,
 * what its entry states besides the transaction's own fields.
 * @returns The Custody inner operation.
 * @throws {@link SignerCapabilityError} if Custody has no Batch operation for
 * the transaction type, or the transaction sets a field it cannot carry.
 */
export function toBatchInnerOperation(
  inner: InnerTransaction,
  refs?: PartyRefs,
  send?: BatchSendDetail,
): BatchInnerOperation {
  const transactor = inner.TransactionType
  if (inner.TransactionType === 'ConfidentialMPTSend' && send !== undefined) {
    assertRepresentable(inner, UNREPRESENTABLE_SEND_FIELDS)
    return toBatchSendOperation(inner, send)
  }
  if (!NATIVE_XRPL_TRANSACTORS.has(transactor)) {
    throw new SignerCapabilityError(
      `Ripple Custody cannot carry ${transactor} inside a Batch: it has no ` +
        'Batch operation for it. Submit it on its own, or submit the Batch ' +
        'from a local or external signer.',
    )
  }
  assertRepresentable(inner, UNREPRESENTABLE_INNER_FIELDS)
  if (usesConfidentialFields(inner)) {
    // Custody's Batch entry has the fields, but nothing confidential has been
    // run through a Custody Batch, so it is not offered there yet.
    throw new SignerCapabilityError(
      `Ripple Custody cannot carry a ${transactor} that sets a token up for ` +
        'confidential balances inside a Batch. Submit it on its own.',
    )
  }
  // The inner-Batch flag marks where the transaction sits, not what it does.
  // Custody sets it itself, and the per-transactor mappers reject flags they
  // have no name for, so it is cleared before mapping.
  const flags = typeof inner.Flags === 'number' ? inner.Flags : 0
  /* eslint-disable no-bitwise -- clearing one ledger flag bit; `>>> 0` keeps the result unsigned */
  const operation = txToOperation(
    { ...inner, Flags: (flags & ~GlobalFlags.tfInnerBatchTxn) >>> 0 },
    refs,
  )
  /* eslint-enable no-bitwise */
  const mapped = asBatchInnerOperation(operation)
  if (mapped === undefined) {
    throw new SignerCapabilityError(
      `Ripple Custody cannot carry ${transactor} inside a Batch.`,
    )
  }
  return mapped
}

/**
 * Read a sequence number autofill assigned.
 *
 * @param sequence - The transaction's `Sequence`.
 * @param owner - Whose sequence it is, for the error.
 * @returns The sequence number.
 * @throws {@link IntentValidationError} if it was never assigned.
 */
function requireSequence(sequence: number | undefined, owner: string): number {
  if (sequence === undefined) {
    throw new IntentValidationError(
      `The Batch has no sequence number for ${owner}; it must be autofilled ` +
        'before it is sent to Ripple Custody with explicit sequencing.',
    )
  }
  return sequence
}

/** What one entry of a Custody Batch is built from. */
interface BatchEntryInput {
  /** The submitting account's address. */
  readonly submitter: string

  /** The inner transaction. */
  readonly inner: InnerTransaction

  /** Whether the Batch states its sequence numbers. */
  readonly explicit: boolean

  /** The Custody references the inner transaction's addresses came from. */
  readonly refs?: PartyRefs

  /** For a confidential transfer, what the entry states besides its fields. */
  readonly send?: BatchSendDetail
}

/**
 * How an explicitly sequenced entry states its place: by the ticket its
 * transaction uses, or by its sequence number.
 *
 * @param inner - The inner transaction.
 * @returns The entry's sequencing.
 * @throws {@link IntentValidationError} if it has neither.
 */
function statedSequencing(
  inner: InnerTransaction,
): components['schemas']['Core_ParticipantSequencing'] {
  return inner.TicketSequence === undefined
    ? {
        type: 'AccountSequence',
        value: requireSequence(inner.Sequence, inner.Account),
      }
    : { type: 'Ticket', value: inner.TicketSequence }
}

/**
 * Build one entry of a Custody Batch: the submitter's own operation, or
 * another account's.
 *
 * @param entry - The submitter, the inner transaction, whether sequence
 * numbers are stated, and the Custody references behind its addresses.
 * @returns The entry.
 * @throws {@link IntentValidationError} if another account's transaction is
 * present without explicit sequencing, or a stated sequence is missing.
 */
function toBatchEntry(entry: BatchEntryInput): BatchEntry {
  const { submitter, inner, explicit } = entry
  const operation = toBatchInnerOperation(inner, entry.refs, entry.send)
  const sponsorship = innerSponsorship(inner)
  const sponsored = sponsorship === undefined ? {} : { sponsorship }
  if (!explicit) {
    if (inner.TicketSequence !== undefined) {
      throw new IntentValidationError(
        `${inner.Account}'s ${inner.TransactionType} uses a ticket, so the ` +
          "Batch's sequence numbers cannot be left to Ripple Custody.",
      )
    }
    if (inner.Account !== submitter) {
      throw new IntentValidationError(
        `${inner.Account} has a transaction in this Batch, so its sequence ` +
          'numbers cannot be left to Ripple Custody.',
      )
    }
    return {
      type: 'SubmitterOperation',
      operation,
      sequencing: { type: 'PlatformManaged' },
      ...sponsored,
    }
  }
  const sequencing = statedSequencing(inner)
  return inner.Account === submitter
    ? { type: 'SubmitterOperation', operation, sequencing, ...sponsored }
    : {
        type: 'ParticipantOperation',
        participant: { type: 'Address', address: inner.Account },
        operation,
        sequencing,
        ...sponsored,
      }
}

/**
 * The `sponsorship` parameter of a Batch entry, from its inner transaction's
 * sponsor fields. Custody draws a sponsored entry's reserve from a budget the
 * sponsor funded; it has no way to collect the sponsor's own signature on the
 * Batch.
 *
 * @param inner - The inner transaction.
 * @returns The parameter, or `undefined` when the entry is not sponsored.
 * @throws {@link SignerCapabilityError} if the sponsor would have to sign.
 */
function innerSponsorship(
  inner: InnerTransaction,
): ReturnType<typeof toSponsorshipParams> {
  if (inner.SponsorSignature !== undefined) {
    throw new SignerCapabilityError(
      `Ripple Custody cannot carry a sponsor's signature inside a Batch, ` +
        `which ${inner.Sponsor ?? 'the sponsor'} would have to add to sponsor ` +
        `${inner.Account}'s ${inner.TransactionType}. Have the sponsor fund a ` +
        'budget with `sponsorship.create`.',
    )
  }
  return toSponsorshipParams(inner)
}

/** Inputs for {@link buildBatchOperation}. */
export interface BuildBatchOperationOptions {
  /** The outer Batch. Autofilled when `sequencing` is `'explicit'`. */
  readonly batch: Batch

  /**
   * Who assigns sequence numbers. Custody accepts no mixture:
   * - `'platform'`: Custody assigns every one. Only possible when every inner
   *   transaction belongs to the submitter.
   * - `'explicit'`: the Batch carries them all (from autofill). Required as
   *   soon as another account has an inner transaction, because that account
   *   signs over the inner transactions' hashes.
   */
  readonly sequencing: 'platform' | 'explicit'

  /** The co-signatures collected so far; none for a dry-run. */
  readonly batchSigners?: readonly CustodyBatchSigner[]

  /**
   * The last ledger an explicitly sequenced Batch may land in, when it should
   * differ from the autofilled one. Co-signatures do not cover it.
   */
  readonly lastLedgerSequence?: number

  /**
   * The Custody references each inner transaction's addresses were resolved
   * from, index-aligned with the Batch's inner transactions.
   */
  readonly partyRefs?: ReadonlyArray<PartyRefs | undefined>

  /**
   * What the entry of each confidential transfer Custody built states besides
   * its inner transaction, index-aligned with the inner transactions.
   */
  readonly sends?: ReadonlyArray<BatchSendDetail | undefined>
}

/**
 * Build Custody's `Batch` operation from an XRPL Batch.
 *
 * @param options - The Batch, the sequencing mode and any co-signatures.
 * @returns The operation for a `v0_CreateTransactionOrder` intent.
 * @throws {@link SignerCapabilityError} if an inner transaction cannot be
 * carried in a Custody Batch.
 * @throws {@link IntentValidationError} if the mode is unreadable, another
 * account's transaction is present under platform sequencing, or explicit
 * sequencing is asked for on a Batch that was not autofilled.
 */
export function buildBatchOperation(
  options: BuildBatchOperationOptions,
): BatchOperation {
  const { batch, sequencing } = options
  const explicit = sequencing === 'explicit'
  return {
    type: 'Batch',
    executionMode: executionModeOf(batch),
    entries: batch.RawTransactions.map((raw, index) =>
      toBatchEntry({
        submitter: batch.Account,
        inner: raw.RawTransaction,
        explicit,
        refs: options.partyRefs?.[index],
        send: options.sends?.[index],
      }),
    ),
    batchSigners: Array.from(options.batchSigners ?? []),
    // Co-signatures do not cover the expiry, but a co-signed Batch holding
    // fixed sequence numbers should not stay submittable indefinitely.
    lastLedgerSequence: explicit
      ? (options.lastLedgerSequence ?? batch.LastLedgerSequence)
      : undefined,
    sequencing: explicit
      ? {
          type: 'AccountSequence',
          value: requireSequence(batch.Sequence, batch.Account),
        }
      : { type: 'PlatformManaged' },
  }
}

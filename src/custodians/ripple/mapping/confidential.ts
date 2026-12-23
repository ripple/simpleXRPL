import { MPTokenIssuanceCreateFlags } from 'xrpl'
import type { ConfidentialMPTSend, Transaction } from 'xrpl'

import type { ConfidentialOperation } from '../../../domain/index.js'
import { ConfidentialKeyError, SignerCapabilityError } from '../../../errors.js'
import type { components } from '../../../generated/custody.js'

import { hasFlag } from './flags.js'

type XrplOperation = components['schemas']['Core_XrplOperation']
type BatchSendOperation =
  components['schemas']['Core_BatchInnerOperation_ConfidentialMPTSend']
type MPTokenIdentifier = components['schemas']['Core_Xrpl_MPTokenIdentifier']
type StringsMap = components['schemas']['Core_StringsMap']

/**
 * The Custody operation each confidential operation becomes. Custody names
 * them after the XRPL transaction it builds.
 */
const OPERATION_TYPES = {
  convert: 'ConfidentialMPTConvert',
  convertBack: 'ConfidentialMPTConvertBack',
  mergeInbox: 'ConfidentialMPTMergeInbox',
  send: 'ConfidentialMPTSend',
  clawback: 'ConfidentialMPTClawback',
} as const satisfies Record<ConfidentialOperation['operation'], string>

/** The length of a confidential public key: a compressed curve point. */
const CONFIDENTIAL_PUBLIC_KEY_BYTES = 33

/**
 * A confidential public key as Custody's API carries it: the 33 bytes in
 * base64, where the ledger and this SDK use hex.
 *
 * @param hex - The public key in hex.
 * @returns The same key in base64.
 */
export function toCustodyPublicKey(hex: string): string {
  return toBase64(hex)
}

/**
 * A confidential public key Custody returned, in the ledger's form.
 *
 * @param base64 - The public key in base64.
 * @returns The same key in uppercase hex.
 * @throws {@link ConfidentialKeyError} if it is not a key's length.
 */
export function fromCustodyPublicKey(base64: string): string {
  const key = Buffer.from(base64, 'base64')
  if (key.length !== CONFIDENTIAL_PUBLIC_KEY_BYTES) {
    throw new ConfidentialKeyError(
      'Ripple Custody returned a confidential public key of ' +
        `${key.length} bytes; a key is ${CONFIDENTIAL_PUBLIC_KEY_BYTES}.`,
    )
  }
  return key.toString('hex').toUpperCase()
}

/**
 * The Custody operation type a confidential operation is proposed as.
 *
 * @param operation - The operation.
 * @returns The operation type's name.
 */
export function confidentialOperationType(
  operation: ConfidentialOperation,
): XrplOperation['type'] {
  return OPERATION_TYPES[operation.operation]
}

/**
 * Map a confidential token operation to Custody's native operation. Only the
 * amount and the counterparty are sent: Custody holds the account's
 * confidential key, reads the balances and builds the proof itself.
 *
 * @param operation - The operation.
 * @returns The Custody operation.
 * @throws {@link SignerCapabilityError} if the operation sets something
 *   Custody's operation has no field for.
 */
export function toConfidentialOperation(
  operation: ConfidentialOperation,
): XrplOperation {
  const tokenIdentifier: MPTokenIdentifier = {
    issuanceId: operation.mptIssuanceID,
    type: 'MPTokenIssuanceId',
  }
  switch (operation.operation) {
    case 'convert':
      return {
        type: 'ConfidentialMPTConvert',
        tokenIdentifier,
        amount: operation.amount.toString(),
      }
    case 'convertBack':
      return {
        type: 'ConfidentialMPTConvertBack',
        tokenIdentifier,
        amount: operation.amount.toString(),
      }
    case 'send':
      assertSendIsRepresentable(operation)
      return {
        type: 'ConfidentialMPTSend',
        tokenIdentifier,
        destination: { address: operation.destination, type: 'Address' },
        amount: operation.amount.toString(),
      }
    case 'clawback':
      return {
        type: 'ConfidentialMPTClawback',
        tokenIdentifier,
        holder: { address: operation.holder, type: 'Address' },
      }
    case 'mergeInbox':
    default:
      return { type: 'ConfidentialMPTMergeInbox', tokenIdentifier }
  }
}

/** A confidential transfer, as one of the confidential operations. */
export type ConfidentialSend = Extract<
  ConfidentialOperation,
  { operation: 'send' }
>

/**
 * Refuse a confidential operation Custody cannot carry inside a Batch. It
 * takes a transfer there, with a proof computed ahead of the Batch, and none
 * of the others.
 *
 * @param operation - The operation queued for a Batch.
 * @returns The operation, as a transfer.
 * @throws {@link SignerCapabilityError} for any other operation.
 */
export function assertBatchable(
  operation: ConfidentialOperation,
): ConfidentialSend {
  if (operation.operation !== 'send') {
    throw new SignerCapabilityError(
      `Ripple Custody cannot carry ${OPERATION_TYPES[operation.operation]} ` +
        'inside a Batch: of the confidential operations it takes only a ' +
        'transfer there. Submit this one on its own.',
    )
  }
  return operation
}

/**
 * What a Custody Batch entry states about a confidential transfer besides the
 * transaction's own fields: the amount in the clear, and the sender's balance
 * the proof was computed against.
 */
export interface BatchSendDetail {
  /** The amount, in the token's base units. */
  readonly amount: bigint

  /** The sender's encrypted spendable balance behind the proof, in hex. */
  readonly senderEncryptedBalance: string

  /** That balance's version. */
  readonly senderEncryptedBalanceVersion: number
}

/**
 * A ledger field's bytes as Custody's operation carries them: base64, where
 * the ledger uses hex.
 *
 * @param hex - The bytes in hex.
 * @returns The same bytes in base64.
 */
function toBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64')
}

/**
 * Map a confidential transfer that is already built, proof included, to the
 * operation of a Custody Batch entry. Custody rebuilds the inner transaction
 * from these fields, so every one the transaction carries is passed on.
 *
 * @param inner - The inner transaction.
 * @param detail - The amount, and the balance behind the proof.
 * @returns The Custody inner operation.
 */
export function toBatchSendOperation(
  inner: ConfidentialMPTSend,
  detail: BatchSendDetail,
): BatchSendOperation {
  return {
    type: 'ConfidentialMPTSend',
    tokenIdentifier: {
      issuanceId: inner.MPTokenIssuanceID,
      type: 'MPTokenIssuanceId',
    },
    destination: { address: inner.Destination, type: 'Address' },
    amount: detail.amount.toString(),
    // Hex, unlike the fields below: the entry states this one as the ledger
    // does, and only `cryptographicFields` is base64.
    senderEncryptedBalance: detail.senderEncryptedBalance,
    senderEncryptedBalanceVersion: detail.senderEncryptedBalanceVersion,
    cryptographicFields: {
      type: 'Send',
      senderEncryptedAmount: toBase64(inner.SenderEncryptedAmount),
      destinationEncryptedAmount: toBase64(inner.DestinationEncryptedAmount),
      issuerEncryptedAmount: toBase64(inner.IssuerEncryptedAmount),
      balanceCommitment: toBase64(inner.BalanceCommitment),
      amountCommitment: toBase64(inner.AmountCommitment),
      zkProof: toBase64(inner.ZKProof),
      ...(inner.AuditorEncryptedAmount === undefined
        ? {}
        : { auditorEncryptedAmount: toBase64(inner.AuditorEncryptedAmount) }),
    },
  }
}

/**
 * Refuse a confidential send carrying a field Custody would leave out of the
 * transaction it builds.
 *
 * @param operation - The send.
 * @throws {@link SignerCapabilityError} if it sets a destination tag or
 *   credentials.
 */
function assertSendIsRepresentable(operation: ConfidentialSend): void {
  const unsupported = [
    ['destinationTag', operation.destinationTag],
    ['credentialIDs', operation.credentialIDs],
  ] as const
  for (const [field, value] of unsupported) {
    if (value !== undefined) {
      throw new SignerCapabilityError(
        `Ripple Custody cannot carry \`${field}\` on a confidential ` +
          'transfer: its operation has no field for it.',
      )
    }
  }
}

/**
 * The summary an approver sees for a confidential operation. Amounts are in
 * the token's base units.
 *
 * @param operation - The operation.
 * @returns The summary.
 */
export function confidentialCustomProperties(
  operation: ConfidentialOperation,
): StringsMap {
  const summary: Record<string, string> = {
    transactionType: OPERATION_TYPES[operation.operation],
    account: operation.account,
    mptIssuanceId: operation.mptIssuanceID,
  }
  if ('amount' in operation) {
    summary.amount = `${operation.amount.toString()} (MPT ${operation.mptIssuanceID})`
  }
  if (operation.operation === 'send') {
    summary.destination = operation.destination
  }
  if (operation.operation === 'clawback') {
    summary.holder = operation.holder
  }
  return summary
}

/**
 * Whether a transaction with a long-standing Custody operation uses the
 * fields that set a token up for confidential balances. Those fields exist
 * only where the confidential operations do, so a version without them would
 * build the transaction without what was asked for.
 *
 * @param tx - The transaction.
 * @returns `true` if the transaction needs confidential-token support.
 */
export function usesConfidentialFields(tx: Transaction): boolean {
  if (tx.TransactionType === 'MPTokenIssuanceSet') {
    return (
      tx.IssuerEncryptionKey !== undefined ||
      tx.AuditorEncryptionKey !== undefined
    )
  }
  return (
    tx.TransactionType === 'MPTokenIssuanceCreate' &&
    hasFlag(
      tx.Flags,
      MPTokenIssuanceCreateFlags.tfMPTCanHoldConfidentialBalance,
      'tfMPTCanHoldConfidentialBalance',
    )
  )
}

import type { Transaction } from 'xrpl'

import type { FeeIntent, PartyRefs } from '../../../domain/index.js'
import type { components } from '../../../generated/custody.js'
import { uuidV7 } from '../../../ids/index.js'
import type { IntentSigner } from '../auth/intent-signer.js'

import { buildCustomProperties } from './custom-properties.js'
import { toFeeStrategy } from './fee-strategy.js'
import { toMemos } from './memos.js'
import { buildProposeEnvelope } from './propose-envelope.js'
import { toSponsorshipParams } from './sponsorship.js'
import { txToOperation } from './xrpl-operations.js'

type ProposeIntentBody = components['schemas']['Core_UserSigned']

/** Inputs for building one signed `v0_CreateTransactionOrder` intent envelope. */
export interface BuildEnvelopeOptions {
  /** The Custody domain this intent targets. */
  readonly domainId: string
  /** The intent-author's own Custody user id (resolved once via `GET /v1/me`). */
  readonly authorUserId: string
  /** The Custody account UUID that owns and signs this transaction. */
  readonly accountId: string
  /**
   * The XRPL ledger id backing `accountId`. Required for multi-ledger Vault
   * accounts (no ledger default of their own); omit for legacy single-ledger
   * accounts, where Custody infers it from the account itself.
   */
  readonly ledgerId?: string
  /** The transaction to submit. */
  readonly transaction: Transaction
  /** Fee override; falls back to `Priority: Low` with no cap. */
  readonly fee?: FeeIntent
  /**
   * Stable id making a retry resolve to the same intent. Falls back to a fresh
   * time-ordered {@link uuidV7} when omitted, though in practice the pipeline
   * always supplies one so it is fixed before the intent is created.
   */
  readonly idempotencyKey?: string
  /**
   * The Custody references the transaction's addresses were resolved from;
   * each is sent in place of its address where the operation can name an
   * account or endpoint.
   */
  readonly partyRefs?: PartyRefs
}

/** An unsigned `v0_CreateTransactionOrder` payload, and the id it carries. */
export interface TransactionOrderPayload {
  /** The payload, ready to propose or dry-run. */
  readonly payload: Extract<
    components['schemas']['Core_ProposeUserIntentPayload'],
    { type: 'v0_CreateTransactionOrder' }
  >
  /** The intent id: the payload's own id, which the envelope must match. */
  readonly intentId: string
  /** The human-readable summary the intent carries. */
  readonly customProperties: components['schemas']['Core_StringsMap']
}

/** The fields of one native XRPL transaction order, in Custody's terms. */
export interface TransactionOrderFields {
  /** The Custody account that owns and signs the transaction. */
  readonly accountId: string
  /** The XRPL ledger backing the account (see {@link BuildEnvelopeOptions}). */
  readonly ledgerId?: string
  /** The order's id: the idempotency key, and the intent's id. */
  readonly id: string
  /** The operation, as Custody's API defines it. */
  readonly operation: components['schemas']['Core_XrplOperation']
  /** The fee strategy; defaults to `Priority: Low`. */
  readonly feeStrategy?: components['schemas']['Core_XrplFeeStrategy']
  /** The most the fee may be, in drops. */
  readonly maximumFee?: string
  /** Memos; none by default. */
  readonly memos?: ReadonlyArray<components['schemas']['Core_XrplMemo']>
  /** The XRPL `SourceTag`. */
  readonly sourceTag?: number
  /** The order's own custom properties; none by default. */
  readonly customProperties?: components['schemas']['Core_StringsMap']
  /** Who pays the order's fee and reserve, when another account does. */
  readonly sponsorship?: components['schemas']['Core_XrplSponsorshipParams']
}

/**
 * Assemble an unsigned `v0_CreateTransactionOrder` payload from an order's
 * fields, filling the defaults Custody requires: a `Priority: Low` fee
 * strategy, no memos, and no custom properties.
 *
 * @param fields - The account, id, operation, and optional order fields.
 * @returns The payload, ready to propose or dry-run.
 */
export function transactionOrderPayload(
  fields: TransactionOrderFields,
): TransactionOrderPayload['payload'] {
  return {
    id: fields.id,
    accountId: fields.accountId,
    ledgerId: fields.ledgerId,
    parameters: {
      feeStrategy: fields.feeStrategy ?? toFeeStrategy(undefined).feeStrategy,
      maximumFee: fields.maximumFee,
      memos: Array.from(fields.memos ?? []),
      sourceTag: fields.sourceTag,
      operation: fields.operation,
      sponsorship: fields.sponsorship,
      type: 'XRPL',
    },
    customProperties: fields.customProperties ?? {},
    type: 'v0_CreateTransactionOrder',
  }
}

/**
 * Map a transaction to an unsigned `v0_CreateTransactionOrder` payload: the
 * native operation, the fee strategy, memos, and a human-readable
 * `customProperties` summary.
 *
 * @param options - The account, transaction, fee, and idempotency key.
 * @returns The payload, its intent id, and its custom properties.
 * @throws {@link SignerCapabilityError} if the transactor (or one of its
 * fields) has no native Custody representation.
 */
export function buildTransactionOrderPayload(
  options: Omit<BuildEnvelopeOptions, 'domainId' | 'authorUserId'>,
): TransactionOrderPayload {
  const { feeStrategy, maximumFee } = toFeeStrategy(options.fee)
  const customProperties = buildCustomProperties(options.transaction)
  // The payload carries its own id, which must match the envelope id — the
  // caller's idempotency key resolves a retry to the same intent. Resolve it
  // once here (falling back to a fresh id) so both stay in sync.
  const intentId = options.idempotencyKey ?? uuidV7()
  return {
    payload: transactionOrderPayload({
      accountId: options.accountId,
      ledgerId: options.ledgerId,
      id: intentId,
      operation: txToOperation(options.transaction, options.partyRefs),
      feeStrategy,
      maximumFee,
      memos: toMemos(options.transaction),
      sourceTag: options.transaction.SourceTag,
      customProperties,
      sponsorship: toSponsorshipParams(options.transaction),
    }),
    intentId,
    customProperties,
  }
}

/**
 * Build and sign a `v0_CreateTransactionOrder` intent envelope: map the
 * transaction to Custody's native operation (see
 * {@link buildTransactionOrderPayload}), then sign the canonicalized request
 * with the intent-author key.
 *
 * @param intentSigner - Signs the canonicalized request.
 * @param options - The domain, author, account, transaction, and fee.
 * @returns The signed `{ request, signature }` body ready to POST to
 * `/v1/intents`.
 * @throws {@link SignerCapabilityError} if the transactor (or one of its
 * fields) has no native Custody representation.
 */
export async function buildProposeIntentBody(
  intentSigner: IntentSigner,
  options: BuildEnvelopeOptions,
): Promise<ProposeIntentBody> {
  const { payload, intentId, customProperties } =
    buildTransactionOrderPayload(options)
  return buildProposeEnvelope(intentSigner, {
    domainId: options.domainId,
    authorUserId: options.authorUserId,
    payload,
    overrides: { id: intentId, customProperties },
  })
}

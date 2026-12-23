import { GlobalFlags } from 'xrpl'
import type { Batch, ConfidentialMPTSend } from 'xrpl'

import type {
  Account,
  BatchRequestOperation,
  BatchSubmitRequest,
  SignerBuiltOperation,
} from '../../../domain/index.js'
import { IntentValidationError } from '../../../errors.js'
import { assertBatchable } from '../mapping/confidential.js'
import type {
  BatchSendDetail,
  ConfidentialSend,
} from '../mapping/confidential.js'

import type { ConfidentialAccount } from './confidential-flow.js'
import { computeSendProof } from './confidential-proof.js'
import type { SendProof } from './confidential-proof.js'
import { createTicket } from './ticket.js'

/** An inner transaction as a Batch carries it. */
type InnerTransaction = Batch['RawTransactions'][number]['RawTransaction']

/** A Batch whose confidential transfers Custody has built. */
export interface BuiltBatch {
  /** The whole Batch: every operation as an inner transaction, in order. */
  readonly batch: Batch

  /**
   * What Custody's entry states about each transfer besides its inner
   * transaction, index-aligned with the Batch's inner transactions.
   */
  readonly sends: ReadonlyArray<BatchSendDetail | undefined>
}

/** Inputs for {@link buildConfidentialInners}. */
export interface BuildConfidentialInnersOptions {
  /** The Batch, its operations, its co-signers and the submission context. */
  readonly request: BatchSubmitRequest

  /** Addresses one of this custodian's accounts for the confidential calls. */
  readonly confidentialAccount: (account: Account) => ConfidentialAccount
}

/**
 * Whether an operation of a Batch is one Custody builds.
 *
 * @param operation - The operation.
 * @returns `true` for a confidential operation left to Custody.
 */
function isSignerBuilt(
  operation: BatchRequestOperation,
): operation is SignerBuiltOperation {
  return 'signerBuilt' in operation
}

/**
 * The account an operation in a Batch acts as: the submitter, or one of the
 * co-signers.
 *
 * @param request - The Batch request.
 * @param address - The operation's account.
 * @returns The account.
 * @throws {@link IntentValidationError} if the Batch names no such account.
 */
function accountOf(request: BatchSubmitRequest, address: string): Account {
  const { account } = request.context
  const found =
    account.address === address
      ? account
      : request.cosigners.find((cosigner) => cosigner.address === address)
  if (found === undefined) {
    throw new IntentValidationError(
      `${address} has a confidential transfer in this Batch but is neither ` +
        'its submitter nor one of its co-signers.',
    )
  }
  return found
}

/**
 * The inner transaction of a confidential transfer, from its proof. It uses
 * the ticket the proof is bound to, so it carries no sequence number.
 *
 * @param send - The transfer.
 * @param ticketSequence - The sender's ticket.
 * @param proof - The proof Custody computed for that ticket.
 * @returns The inner transaction.
 */
function sendInner(
  send: ConfidentialSend,
  ticketSequence: number,
  proof: SendProof,
): ConfidentialMPTSend {
  return {
    TransactionType: 'ConfidentialMPTSend',
    Account: send.account,
    Destination: send.destination,
    MPTokenIssuanceID: send.mptIssuanceID,
    SenderEncryptedAmount: proof.senderEncryptedAmount,
    DestinationEncryptedAmount: proof.destinationEncryptedAmount,
    IssuerEncryptedAmount: proof.issuerEncryptedAmount,
    ...(proof.auditorEncryptedAmount === undefined
      ? {}
      : { AuditorEncryptedAmount: proof.auditorEncryptedAmount }),
    BalanceCommitment: proof.balanceCommitment,
    AmountCommitment: proof.amountCommitment,
    ZKProof: proof.zkProof,
    Flags: GlobalFlags.tfInnerBatchTxn,
    Sequence: 0,
    TicketSequence: ticketSequence,
  }
}

/**
 * Build one confidential transfer for a Batch: take the caller's ticket or
 * create one, then have Custody compute the proof bound to it.
 *
 * @param options - The Batch request and the account lookup.
 * @param operation - The transfer, and the caller's ticket if any.
 * @returns The inner transaction, and what the entry states besides it.
 */
async function buildSend(
  options: BuildConfidentialInnersOptions,
  operation: SignerBuiltOperation,
): Promise<{ inner: ConfidentialMPTSend; detail: BatchSendDetail }> {
  const { request } = options
  const send = assertBatchable(operation.signerBuilt)
  const target = options.confidentialAccount(accountOf(request, send.account))
  const ticketSequence =
    operation.ticketSequence ?? (await createTicket(target, request.context))
  const proof = await computeSendProof(target, {
    operation: send,
    ticketSequence,
    timeoutMs: request.context.timeoutMs,
  })
  return {
    inner: sendInner(send, ticketSequence, proof),
    detail: {
      amount: send.amount,
      senderEncryptedBalance: proof.senderEncryptedBalance,
      senderEncryptedBalanceVersion: proof.senderEncryptedBalanceVersion,
    },
  }
}

/**
 * Turn a Batch described with confidential transfers into one made of inner
 * transactions only. Each transfer gets a ticket of its sending account and
 * a proof Custody computes for that ticket, one transfer at a time: a ticket
 * is a transaction of its own, and two for one account must not overlap.
 *
 * @param options - The Batch request and the account lookup.
 * @returns The whole Batch, and each transfer's entry details.
 * @throws {@link SignerCapabilityError} for a confidential operation other
 * than a transfer.
 * @throws {@link UnsupportedInVersionError} if the instance cannot create
 * tickets or compute a proof ahead of a transaction.
 */
export async function buildConfidentialInners(
  options: BuildConfidentialInnersOptions,
): Promise<BuiltBatch> {
  const { request } = options
  const inners: InnerTransaction[] = []
  const sends: Array<BatchSendDetail | undefined> = []
  for (const operation of request.operations ?? []) {
    if (isSignerBuilt(operation)) {
      // eslint-disable-next-line no-await-in-loop -- one at a time; see above
      const built = await buildSend(options, operation)
      inners.push(built.inner)
      sends.push(built.detail)
    } else {
      inners.push(operation)
      sends.push(undefined)
    }
  }
  return {
    batch: {
      ...request.batch,
      RawTransactions: inners.map((inner) => ({ RawTransaction: inner })),
    },
    sends,
  }
}

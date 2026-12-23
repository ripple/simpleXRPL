import { ConfidentialKeyError, SimpleXRPLError } from '../../../errors.js'
import type { components } from '../../../generated/custody.js'
import type { PollSchedule } from '../../poll-schedule.js'
import { pollDelayMs, sleep } from '../../poll-schedule.js'
import type { ConfidentialSend } from '../mapping/confidential.js'

import type { ConfidentialAccount } from './confidential-flow.js'

type ComputeRequest =
  components['schemas']['Core_ApiInitiateParametersComputeRequest_CmptSend']
type ComputeFields =
  components['schemas']['Core_ApiParametersComputeCryptographicFields']
type SendFields =
  components['schemas']['Core_ApiParametersComputeCryptographicFields_Send']
type StatusResponse =
  components['schemas']['Core_ApiParametersComputeStatusResponse']

/**
 * How often to ask whether a proof is ready. Custody computed one in a few
 * seconds on the pre-release builds.
 */
const PROOF_POLL_SCHEDULE: PollSchedule = { initialMs: 1000, maxMs: 5000 }

/**
 * The proof of a confidential transfer, with the ciphertexts it covers and
 * the balance it was computed against. Every value is hex, as on the ledger.
 */
export interface SendProof {
  /** The amount, encrypted to the sender. */
  readonly senderEncryptedAmount: string

  /** The amount, encrypted to the destination. */
  readonly destinationEncryptedAmount: string

  /** The amount, encrypted to the issuer. */
  readonly issuerEncryptedAmount: string

  /** The amount, encrypted to the token's auditor, when it has one. */
  readonly auditorEncryptedAmount?: string

  /** The commitment to the sender's balance. */
  readonly balanceCommitment: string

  /** The commitment to the amount. */
  readonly amountCommitment: string

  /** The zero-knowledge proof. */
  readonly zkProof: string

  /** The sender's encrypted spendable balance the proof was computed against. */
  readonly senderEncryptedBalance: string

  /** That balance's version. */
  readonly senderEncryptedBalanceVersion: number
}

/**
 * Whether computed fields are those of a transfer. The instance tags them
 * with a type the published schema leaves out, so they are told apart by the
 * fields only a transfer has.
 *
 * @param fields - The fields of a finished computation.
 * @returns `true` for a transfer's fields.
 */
function isSendFields(fields: ComputeFields): fields is SendFields {
  return 'senderEncryptedAmount' in fields && 'amountCommitment' in fields
}

/**
 * Read a finished computation's fields as a transfer's proof.
 *
 * @param fields - The fields Custody returned, if any.
 * @param address - The sending account, for the error.
 * @returns The proof.
 * @throws {@link SimpleXRPLError} if the fields are missing or incomplete.
 */
function toSendProof(
  fields: ComputeFields | undefined,
  address: string,
): SendProof {
  if (
    fields === undefined ||
    !isSendFields(fields) ||
    fields.senderEncryptedBalance === undefined ||
    fields.senderEncryptedBalanceVersion === undefined
  ) {
    throw new SimpleXRPLError(
      'Ripple Custody finished computing the proof of a confidential ' +
        `transfer from ${address}, but did not return all of its fields.`,
    )
  }
  return {
    senderEncryptedAmount: fields.senderEncryptedAmount.toUpperCase(),
    destinationEncryptedAmount: fields.destinationEncryptedAmount.toUpperCase(),
    issuerEncryptedAmount: fields.issuerEncryptedAmount.toUpperCase(),
    // An instance spells a missing auditor as `null`.
    auditorEncryptedAmount: fields.auditorEncryptedAmount?.toUpperCase(),
    balanceCommitment: fields.balanceCommitment.toUpperCase(),
    amountCommitment: fields.amountCommitment.toUpperCase(),
    zkProof: fields.zkProof.toUpperCase(),
    senderEncryptedBalance: fields.senderEncryptedBalance.toUpperCase(),
    senderEncryptedBalanceVersion: fields.senderEncryptedBalanceVersion,
  }
}

/**
 * What a computation that did not complete reported, in a few words.
 *
 * @param response - Custody's status response.
 * @returns The reason it gave, or its status.
 */
function failureOf(response: StatusResponse): string {
  const reason: unknown = Reflect.get(response, 'error')
  return typeof reason === 'string' && reason !== '' ? reason : response.status
}

/** What a transfer's proof is computed for. */
export interface SendProofRequest {
  /** The transfer. */
  readonly operation: ConfidentialSend

  /** The sender's ticket the transfer will use; the proof is bound to it. */
  readonly ticketSequence: number

  /** How long to wait for the proof; the custodian's default when omitted. */
  readonly timeoutMs?: number
}

/**
 * Start computing a transfer's proof.
 *
 * @param target - The sending account.
 * @param request - The transfer and its ticket.
 * @returns The computation's id.
 * @throws {@link ConfidentialKeyError} if no ledger id is known for the
 * account.
 */
async function startCompute(
  target: ConfidentialAccount,
  request: SendProofRequest,
): Promise<string> {
  const { state, api, account, accountId } = target
  const { operation, ticketSequence } = request
  if (account.ledgerId === undefined) {
    throw new ConfidentialKeyError(
      'Ripple Custody computes a confidential proof for one ledger, and no ' +
        `ledger id is known for ${account.address}.`,
    )
  }
  // The instance requires `type`, which the published schema leaves out.
  const body: ComputeRequest & { type: 'cmpt-send' } = {
    type: 'cmpt-send',
    tokenIdentifier: { issuanceId: operation.mptIssuanceID },
    amount: operation.amount.toString(),
    destination: operation.destination,
    ledgerId: account.ledgerId,
    ticketSequence,
  }
  const started = await api.call('initiateParametersCompute', {
    path: { domainId: state.domainId, accountId },
    body,
  })
  return started.id
}

/**
 * Have Custody compute the proof of a confidential transfer ahead of the
 * transaction, bound to a ticket of the sending account. Custody holds the
 * account's confidential key, so only it can; nothing reaches the ledger.
 *
 * @param target - The sending account.
 * @param request - The transfer, its ticket and how long to wait.
 * @returns The proof, with the balance it was computed against.
 * @throws {@link UnsupportedInVersionError} if the instance does not compute
 * proofs ahead of a transaction (no official release does yet).
 * @throws {@link ConfidentialKeyError} if no ledger id is known for the
 * account.
 * @throws {@link SimpleXRPLError} if the computation fails, returns
 * incomplete fields, or does not finish in time.
 */
export async function computeSendProof(
  target: ConfidentialAccount,
  request: SendProofRequest,
): Promise<SendProof> {
  const { state, api, account, accountId } = target
  const computeId = await startCompute(target, request)
  const deadline = Date.now() + (request.timeoutMs ?? state.defaultTimeoutMs)
  for (let attempt = 0; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    const status = await api.call('getParametersComputeStatus', {
      path: { domainId: state.domainId, accountId, computeId },
    })
    if (status.status === 'Completed') {
      return toSendProof(status.cryptographicFields, account.address)
    }
    if (status.status !== 'Pending' && status.status !== 'Preparing') {
      throw new SimpleXRPLError(
        'Ripple Custody could not compute the proof of a confidential ' +
          `transfer from ${account.address}: ${failureOf(status)}. The usual ` +
          'cause is a spendable balance smaller than the amount; merge the ' +
          'inbox first if the funds were received.',
      )
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new SimpleXRPLError(
        'Ripple Custody did not finish computing the proof of a ' +
          `confidential transfer from ${account.address} in time. Submit ` +
          'the Batch again, or raise `defaultTimeoutMs`.',
      )
    }
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    await sleep(Math.min(pollDelayMs(attempt, PROOF_POLL_SCHEDULE), remaining))
  }
}

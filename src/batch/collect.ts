import type { Account, PartyRefs } from '../domain/index.js'
import { IntentValidationError } from '../errors.js'

import { assertOperationCount, toBatchInner } from './assemble.js'
import type { BatchInner } from './assemble.js'
import type { BatchCapture, CapturedOperation } from './capture.js'
import type { BatchOperation } from './types.js'

/** The operations of a Batch, as collected from the caller's callback. */
export interface CollectedInners {
  /** The operations, in order. */
  readonly inners: BatchInner[]

  /**
   * The custodian references behind each operation's addresses, index-aligned
   * with `inners`. Used only by a signer that builds the Batch itself.
   */
  readonly partyRefs: Array<PartyRefs | undefined>
}

/**
 * The custodian references a captured operation's addresses were resolved
 * from, when they mean something to the Batch's submitter. A reference is
 * resolved by the custodian of the account the operation acts as; only when
 * that is also the submitter's custodian can the Batch name it.
 *
 * @param captured - What the operation captured.
 * @param submitter - The account submitting the Batch.
 * @returns The references, or `undefined` when there are none to pass on.
 */
function partyRefsFor(
  captured: CapturedOperation,
  submitter: Account,
): PartyRefs | undefined {
  if (
    captured.kind !== 'transaction' ||
    captured.request.account.signer !== submitter.signer
  ) {
    return undefined
  }
  return captured.request.partyRefs
}

/**
 * Redeem the operations a callback returned for what they captured, in
 * order: a built transaction each, or a confidential operation the Batch
 * builds when it is assembled.
 *
 * @param operations - What the caller's callback returned.
 * @param capture - The capture the callback's builder belongs to.
 * @param submitter - The account submitting the Batch.
 * @returns The Batch's operations, and the custodian references behind each
 * one's addresses.
 * @throws {@link IntentValidationError} if there are too few or too many
 * operations, or one is invalid or not from this Batch's builder.
 */
export async function collectInners(
  operations: readonly BatchOperation[],
  capture: BatchCapture,
  submitter: Account,
): Promise<CollectedInners> {
  if (!Array.isArray(operations)) {
    throw new IntentValidationError(
      'The Batch callback must return an array of operations.',
    )
  }
  assertOperationCount(operations.length)
  const inners: BatchInner[] = []
  const partyRefs: Array<PartyRefs | undefined> = []
  for (const operation of operations) {
    // eslint-disable-next-line no-await-in-loop -- in order: the first invalid operation is the one reported
    const captured = await capture.take(operation)
    inners.push(toBatchInner(captured))
    partyRefs.push(partyRefsFor(captured, submitter))
  }
  return { inners, partyRefs }
}

import type { TxResponse } from 'xrpl'

import type { Account, SubmissionResult } from '../domain/index.js'
import { IntentValidationError, SimpleXRPLError } from '../errors.js'
import type {
  QueuedConfidentialOperation,
  SubmissionHost,
  SubmitRequest,
} from '../pipeline/index.js'
import {
  AccountVertical,
  Credential,
  Domain,
  IOU,
  Token,
  XRP,
} from '../verticals/index.js'

import type { BatchBuilder, BatchOperation, BatchView } from './types.js'

/**
 * What a captured write gets back in place of a real result. Nothing was
 * submitted, so it carries no hash and an empty response; batchable methods
 * only attach their intent output to it.
 */
/* eslint-disable @typescript-eslint/consistent-type-assertions -- an empty stand-in for a ledger response that never happened */
const CAPTURED_RESULT: SubmissionResult = {
  source: 'xrpld',
  intent: undefined,
  response: { result: {} } as unknown as TxResponse,
}
/* eslint-enable @typescript-eslint/consistent-type-assertions */

/**
 * Per-submission options that have no meaning on an inner transaction: the
 * Batch is priced, pre-flighted, de-duplicated and awaited as a whole.
 */
const BATCH_LEVEL_OPTIONS = [
  'fee',
  'dryRun',
  'idempotencyKey',
  'timeoutMs',
  'customProperties',
  'async',
  'autoReleaseQuarantine',
] as const

/**
 * The write methods that can go in a Batch, per vertical: each builds exactly
 * one transaction, and none returns a value read from the ledger's response.
 * {@link BatchBuilder} states the same lists as types.
 *
 * The confidential token methods are here too. Inside a Batch each is one
 * transaction: none merges an inbox or locks a holder first.
 */
const BATCHABLE = {
  xrp: ['transfer', 'buyOffer', 'sellOffer', 'cancelOffer'],
  iou: [
    'authorize',
    'clawback',
    'transfer',
    'buyOffer',
    'sellOffer',
    'cancelOffer',
  ],
  token: [
    'authorize',
    'unauthorize',
    'grantHolder',
    'revokeHolder',
    'lock',
    'unlock',
    'destroy',
    'transfer',
    'clawback',
    'enableConfidential',
    'convertToConfidential',
    'mergeInbox',
    'confidentialTransfer',
    'convertToPublic',
    'confidentialClawback',
  ],
  credential: ['issue', 'accept', 'delete'],
  domain: ['setCredentials', 'delete'],
  account: ['set', 'setRegularKey', 'depositPreauth'],
} as const

/**
 * What one queued operation captured: a transaction its write method built,
 * or a confidential operation whose transaction the Batch builds itself.
 */
export type CapturedOperation =
  | { readonly kind: 'transaction'; readonly request: SubmitRequest }
  | {
      readonly kind: 'confidential'
      readonly queued: QueuedConfidentialOperation
    }

/** What each queued operation captured, keyed by the operation. */
type Captures = Map<BatchOperation, Promise<CapturedOperation>>

/** What one `batch.submit` call captures its operations with. */
export interface BatchCapture {
  /** The builder to hand to the caller's callback. */
  readonly builder: BatchBuilder

  /**
   * Resolve an operation this builder queued to what it captured. Each
   * operation resolves once: it is one inner transaction of one Batch.
   *
   * @throws {@link IntentValidationError} if the operation was not queued by
   * this builder, was already taken, or the write it queued was invalid.
   */
  readonly take: (operation: BatchOperation) => Promise<CapturedOperation>
}

/** Runs a write against a capturing host and returns its queued operation. */
interface Queue {
  (
    label: string,
    run: (host: SubmissionHost) => Promise<unknown>,
  ): BatchOperation
}

/**
 * The per-submission options a captured operation carries.
 *
 * @param captured - What the write captured.
 * @returns The options, by name.
 */
function optionsOf(
  captured: CapturedOperation,
): Partial<Record<(typeof BATCH_LEVEL_OPTIONS)[number], unknown>> {
  return captured.kind === 'transaction'
    ? captured.request
    : (captured.queued.options ?? {})
}

/**
 * Reduce what a write captured to the single operation a Batch can carry.
 *
 * @param label - The method that was called, for error messages.
 * @param captured - Everything the method captured.
 * @returns The one captured operation.
 * @throws {@link IntentValidationError} if the method built no transaction or
 * several, or set an option that only applies to a whole submission.
 */
function singleCaptured(
  label: string,
  captured: readonly CapturedOperation[],
): CapturedOperation {
  if (captured.length !== 1) {
    throw new IntentValidationError(
      `${label} built ${captured.length} transactions; a batched operation must build exactly one.`,
    )
  }
  const [only] = captured
  const options = optionsOf(only)
  for (const option of BATCH_LEVEL_OPTIONS) {
    if (options[option] !== undefined) {
      throw new IntentValidationError(
        `${label}: the \`${option}\` option cannot be set on a batched operation. ` +
          'Only `from` and `sponsor` apply to a single operation; the rest belong to the Batch.',
      )
    }
  }
  return only
}

/**
 * A host in capture mode (see `SubmissionHost.capture`): writes made against
 * it are recorded in `requests` instead of being submitted.
 *
 * @param host - The client the writes would otherwise submit through.
 * @param from - The Batch's submitting account, the default for every operation.
 * @param captured - Receives everything the write captures.
 * @returns The capturing host.
 */
function capturingHost(
  host: SubmissionHost,
  from: Account,
  captured: CapturedOperation[],
): SubmissionHost {
  return {
    ledger: host.ledger,
    confidentialKeys: host.confidentialKeys,
    resolveAccount(selector): Account {
      return selector === undefined ? from : host.resolveAccount(selector)
    },
    registerLocalAccount(): Account {
      throw new SimpleXRPLError('An account cannot be registered in a Batch.')
    },
    primaryAddress: () => from.address,
    capture(request): SubmissionResult {
      captured.push({ kind: 'transaction', request })
      return CAPTURED_RESULT
    },
    captureConfidential(queued): SubmissionResult {
      captured.push({ kind: 'confidential', queued })
      return CAPTURED_RESULT
    },
  }
}

/**
 * Build the function that queues one operation: it runs a write against a
 * capturing host and keeps the submission the write built.
 *
 * @param host - The client the writes would otherwise submit through.
 * @param from - The Batch's submitting account.
 * @param captures - Receives each queued operation's captured submission.
 * @returns The queueing function.
 */
function queueOn(
  host: SubmissionHost,
  from: Account,
  captures: Captures,
): Queue {
  return (label, run) => {
    const seen: CapturedOperation[] = []
    const captured = Promise.resolve()
      .then(async () => run(capturingHost(host, from, seen)))
      .then(() => singleCaptured(label, seen))
    // The operation is only awaited once the whole array is submitted. Mark the
    // rejection handled until then, so an invalid operation surfaces from
    // `batch.submit` rather than as an unhandled rejection.
    captured.catch(() => undefined)

    const operation: BatchOperation = Object.freeze({ label })
    captures.set(operation, captured)
    return operation
  }
}

/**
 * Build the function that re-exposes a vertical's batchable write methods so
 * each queues its transaction instead of submitting it.
 *
 * @param queue - Queues one captured operation.
 * @returns A function from a vertical's name, class and batchable method names
 * to its view.
 */
function viewsOn(queue: Queue) {
  return <
    Instance extends object,
    const Method extends keyof Instance & string,
  >(
    name: string,
    Vertical: new (host: SubmissionHost) => Instance,
    methods: readonly Method[],
  ): BatchView<Instance, Method> => {
    const entries = methods.map((method) => [
      method,
      (...args: unknown[]): BatchOperation =>
        queue(`${name}.${method}`, async (capturing) => {
          const target = new Vertical(capturing)
          // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- `methods` only names write methods
          const write = target[method] as (...params: unknown[]) => unknown
          await Reflect.apply(write, target, args)
        }),
    ])
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- built from `methods`: exactly the view's keys
    return Object.freeze(Object.fromEntries(entries)) as BatchView<
      Instance,
      Method
    >
  }
}

/**
 * Set up capture for one `batch.submit` call: the builder handed to the
 * callback (the batchable write methods of every vertical, each queueing
 * instead of submitting) and the function that redeems what it queued.
 *
 * Captures are kept per call, so an operation cannot be carried into another
 * Batch, where it would keep the account it was built for.
 *
 * @param host - The client the Batch is submitted through.
 * @param from - The Batch's submitting account.
 * @returns The builder and its `take` function.
 */
export function captureBatch(
  host: SubmissionHost,
  from: Account,
): BatchCapture {
  const captures: Captures = new Map()
  const view = viewsOn(queueOn(host, from, captures))
  const builder: BatchBuilder = {
    xrp: view('xrp', XRP, BATCHABLE.xrp),
    iou: view('iou', IOU, BATCHABLE.iou),
    token: view('token', Token, BATCHABLE.token),
    credential: view('credential', Credential, BATCHABLE.credential),
    domain: view('domain', Domain, BATCHABLE.domain),
    account: view('account', AccountVertical, BATCHABLE.account),
  }
  return {
    builder: Object.freeze(builder),
    async take(operation): Promise<CapturedOperation> {
      const captured = captures.get(operation)
      if (captured === undefined) {
        throw new IntentValidationError(
          'A Batch only accepts operations made by the builder passed to its ' +
            'callback, each used once, e.g. ' +
            '`(op) => [op.xrp.transfer(...), op.token.transfer(...)]`.',
        )
      }
      captures.delete(operation)
      return captured
    },
  }
}

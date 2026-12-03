import type { Transaction } from 'xrpl'

import type {
  SignedEnvelope,
  SubmissionContext,
  TransactorType,
} from '../../../domain/index.js'
import {
  CustodyApiError,
  IntentPendingError,
  SignerCapabilityError,
} from '../../../errors.js'
import type { components } from '../../../generated/custody.js'
import { pollDelayMs, sleep } from '../../poll-schedule.js'
import type { PollSchedule } from '../../poll-schedule.js'
import type { RippleCustodyState } from '../construction.js'
import { buildCustomProperties } from '../mapping/custom-properties.js'
import { buildSignManifestIntentBody } from '../mapping/manifest-envelope.js'
import { NATIVE_XRPL_TRANSACTORS } from '../mapping/xrpl-operations.js'

import { resolveSigningPublicKey } from './account-key.js'
import { pollIntentUntilExecuted } from './intent-polling.js'
import { assembleSignedTransaction, buildSigningPreimage } from './raw-sign.js'

/** Runs the custodian's dry-run pre-flight for an intent payload, if enabled. */
interface DryRunStep {
  (
    payload: components['schemas']['Core_ProposeUserIntentPayload'],
    customProperties: components['schemas']['Core_StringsMap'],
  ): Promise<void>
}

/** Inputs for {@link signRawTransaction} (and its envelope-building step). */
export interface SignRawOptions {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState
  /** The fully autofilled transaction to sign. */
  readonly tx: Transaction
  /** The submission context. */
  readonly ctx: SubmissionContext
  /** The Custody account UUID that owns `tx`. */
  readonly accountId: string
  /** The custodian's dry-run pre-flight step. */
  readonly maybeDryRun: DryRunStep
}

/**
 * Guard the raw-signing path: it only applies to non-native transactors, and
 * only when explicitly enabled.
 *
 * @param state - The custodian's construction state.
 * @param transactor - The transactor being signed.
 * @throws {@link SignerCapabilityError} if `transactor` is native, or raw
 * signing is disabled.
 */
export function assertRawEligible(
  state: RippleCustodyState,
  transactor: TransactorType,
): void {
  if (NATIVE_XRPL_TRANSACTORS.has(transactor)) {
    throw new SignerCapabilityError(
      `RippleCustody signs ${transactor} through its governed native path; there is no standalone signed envelope to produce. Call submitAndWait instead of sign.`,
    )
  }
  if (!state.allowRawSigning) {
    throw new SignerCapabilityError(
      `RippleCustody cannot sign ${transactor}: it has no native operation for it and allowRawSigning is disabled. Either route this account's ${transactor} through a signer that models it natively, or enable allowRawSigning — which lets Custody sign an opaque payload its transfer policies and approval rules cannot inspect.`,
    )
  }
}

/**
 * Resolve the account's public key and build the signed `v0_SignManifest`
 * envelope for its preimage.
 *
 * @param options - The state, transaction, context, and account id.
 * @returns The `SigningPubKey`-stamped transaction and the signed envelope.
 */
async function buildManifestEnvelope(options: SignRawOptions): Promise<{
  preparedTx: Transaction
  body: Awaited<ReturnType<typeof buildSignManifestIntentBody>>
}> {
  const { state, tx, ctx, accountId } = options
  const signingPubKey = await resolveSigningPublicKey(
    state.client,
    state.domainId,
    accountId,
  )
  const { preparedTx, preimageBase64 } = buildSigningPreimage(tx, signingPubKey)
  const body = await buildSignManifestIntentBody(
    state.intentSigner,
    buildCustomProperties(tx),
    {
      domainId: state.domainId,
      authorUserId: state.authorUserId,
      accountId,
      ledgerId: ctx.account.ledgerId,
      preimageBase64,
      idempotencyKey: ctx.idempotencyKey,
    },
  )
  return { preparedTx, body }
}

/**
 * Cadence for re-reading a manifest whose intent has executed. Custody's vault
 * signs after the intent executes, so the signature appears a few seconds
 * later than the `Executed` status does.
 */
const SIGNATURE_SCHEDULE: PollSchedule = { initialMs: 1000, maxMs: 4000 }

/** HTTP status for a manifest Custody has not recorded yet. */
const HTTP_NOT_FOUND = 404

/**
 * Read a manifest's raw signature once.
 *
 * @param state - The custodian's construction state.
 * @param accountId - The Custody account UUID that signs it.
 * @param manifestId - The manifest id (the envelope's own id).
 * @returns The signature, base64-encoded, or `undefined` if the vault has not
 * produced it yet.
 * @throws {@link SignerCapabilityError} if the manifest holds a value that is
 * not a raw signature.
 */
async function readManifestSignature(
  state: RippleCustodyState,
  accountId: string,
  manifestId: string,
): Promise<string | undefined> {
  let manifest: components['schemas']['Core_ApiManifest']
  try {
    manifest = await state.client.get<
      components['schemas']['Core_ApiManifest']
    >(
      `/v1/domains/${state.domainId}/accounts/${accountId}/manifests/${manifestId}`,
    )
  } catch (error) {
    if (error instanceof CustodyApiError && error.status === HTTP_NOT_FOUND) {
      return undefined
    }
    throw error
  }
  const { value } = manifest.data
  // Custody sends `null` while there is no value, whatever the schema says.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- see above
  if (value === undefined || value === null) {
    return undefined
  }
  if (value.type !== 'Unsafe') {
    throw new SignerCapabilityError(
      `RippleCustody did not return a raw signature for manifest '${manifestId}'.`,
    )
  }
  return value.signature
}

/** Which manifest to read, and how long to wait for its signature. */
export interface ManifestSignatureRequest {
  /** The Custody account UUID that signs it. */
  readonly accountId: string
  /** The manifest id (the envelope's own id). */
  readonly manifestId: string
  /** How long to wait, in milliseconds. */
  readonly timeoutMs: number
}

/**
 * Fetch an executed manifest's raw signature, waiting for the vault to produce
 * it: the intent reports `Executed` before the signature is stored. The last
 * read lands on the deadline, so the whole budget is used.
 *
 * @param state - The custodian's construction state.
 * @param request - The account, the manifest and the time to wait.
 * @returns The signature, base64-encoded.
 * @throws {@link IntentPendingError} if the signature is still not there when
 * the wait ends; the manifest intent can be read again later.
 * @throws {@link SignerCapabilityError} if the manifest holds something other
 * than a raw signature.
 */
async function fetchManifestSignature(
  state: RippleCustodyState,
  request: ManifestSignatureRequest,
): Promise<string> {
  const { accountId, manifestId } = request
  const deadline = Date.now() + request.timeoutMs
  for (let attempt = 0; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    const signature = await readManifestSignature(state, accountId, manifestId)
    if (signature !== undefined) {
      return signature
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new IntentPendingError(
        manifestId,
        'ripple-custody',
        'Executed, signature not available yet',
      )
    }
    const delay = Math.min(pollDelayMs(attempt, SIGNATURE_SCHEDULE), remaining)
    // eslint-disable-next-line no-await-in-loop -- sequential polling
    await sleep(delay)
  }
}

/**
 * Wait for a proposed manifest intent to execute and then for its signature,
 * both inside one time budget: the signature wait gets only what the intent
 * wait left over, so the caller never waits longer than it asked to.
 *
 * @param state - The custodian's construction state.
 * @param request - The account, the manifest and the total time to wait.
 * @returns The signature, base64-encoded.
 * @throws {@link IntentValidationError} if the intent is rejected, expires or
 * fails.
 * @throws {@link IntentPendingError} if the budget runs out first.
 */
export async function awaitManifestSignature(
  state: RippleCustodyState,
  request: ManifestSignatureRequest,
): Promise<string> {
  const { accountId, manifestId, timeoutMs } = request
  const deadline = Date.now() + timeoutMs
  await pollIntentUntilExecuted({
    client: state.client,
    domainId: state.domainId,
    intentId: manifestId,
    timeoutMs,
  })
  return fetchManifestSignature(state, {
    accountId,
    manifestId,
    timeoutMs: Math.max(0, deadline - Date.now()),
  })
}

/**
 * Run the raw-signing path (RippleRaw): resolve the account's public
 * key, build and sign the preimage, submit the `v0_SignManifest` intent, poll
 * it to completion, then reassemble the fully signed transaction.
 *
 * @param options - The state, transaction, context, account id, and dry-run step.
 * @returns The signed transaction blob and hash.
 * @throws {@link SignerCapabilityError} if `tx`'s transactor is native, or raw
 * signing is disabled.
 */
export async function signRawTransaction(
  options: SignRawOptions,
): Promise<SignedEnvelope> {
  const { state, tx, ctx, accountId, maybeDryRun } = options
  assertRawEligible(state, tx.TransactionType)
  state.versionGuard.assertRawSigning(tx.TransactionType)
  const { preparedTx, body } = await buildManifestEnvelope(options)
  await maybeDryRun(body.request.payload, body.request.customProperties)
  await state.client.post('/v1/intents', body)

  const signatureBase64 = await awaitManifestSignature(state, {
    accountId,
    manifestId: body.request.id,
    timeoutMs: ctx.timeoutMs ?? state.defaultTimeoutMs,
  })
  return assembleSignedTransaction(preparedTx, signatureBase64)
}

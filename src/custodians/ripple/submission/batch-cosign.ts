import {
  decodeAccountID,
  encodeForSigningBatch,
  hashes,
  verifyKeypairSignature,
} from 'xrpl'
import type { Batch, BatchSigner } from 'xrpl'

import type { Account, BatchSignRequest } from '../../../domain/index.js'
import {
  BatchCosignError,
  BatchSigningMismatchError,
  SignerCapabilityError,
  UnsupportedInVersionError,
} from '../../../errors.js'
import type { components } from '../../../generated/custody.js'
import type { RippleCustodyState } from '../construction.js'
import { describeOperations } from '../mapping/batch.js'
import { buildSignManifestIntentBody } from '../mapping/manifest-envelope.js'

import { resolveSigningPublicKey } from './account-key.js'
import { pollIntentUntilExecuted } from './intent-polling.js'
import { fetchManifestSignature } from './raw-flow.js'
import { base64ToUpperHex } from './raw-sign.js'

type BatchSigningData = components['schemas']['Core_ApiBatchSigningData']
type CustodyBatchSigner = components['schemas']['Core_BatchSigner']

/**
 * The bytes one account signs to co-sign a Batch: the submitter, the outer
 * sequence, the mode flags, every inner transaction's hash, and the co-signing
 * account itself. Computed exactly as the client library does when a local
 * wallet co-signs.
 *
 * @param batch - The autofilled outer Batch.
 * @param account - The co-signing account's address.
 * @returns The signing payload, uppercase hex.
 */
export function batchSigningPayload(batch: Batch, account: string): string {
  const sequence =
    batch.Sequence === undefined || batch.Sequence === 0
      ? (batch.TicketSequence ?? 0)
      : batch.Sequence
  const fields = {
    account: batch.Account,
    sequence,
    flags: batch.Flags,
    txIDs: batch.RawTransactions.map((raw) =>
      hashes.hashSignedTx(raw.RawTransaction),
    ),
    batchAccount: account,
  }
  // The encoder takes these signing fields, though it is typed as taking a
  // whole transaction.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
  return encodeForSigningBatch(fields as never).toUpperCase()
}

/**
 * Check what Custody asks each co-signer to sign against the Batch the caller
 * described, before anyone signs.
 *
 * Custody builds the inner transactions itself and reports one signing payload
 * per co-signer. A co-signer's signature authorizes whatever those bytes
 * commit to, so each payload is recomputed here from the caller's own Batch and
 * must match exactly, and the set of co-signers must be the one the Batch
 * implies. On any difference nothing is signed.
 *
 * @param batch - The autofilled Batch the caller's operations produced.
 * @param cosigners - The accounts the Batch needs co-signatures from.
 * @param signingData - Custody's dry-run signing data for the same Batch.
 * @returns Custody's signer entry for each co-signer, keyed by address.
 * @throws {@link BatchSigningMismatchError} if Custody's signers or payloads
 * differ from the ones computed here.
 */
export function verifyBatchSigningData(
  batch: Batch,
  cosigners: readonly Account[],
  signingData: BatchSigningData,
): Map<string, BatchSigningData['signers'][number]> {
  const expected = new Set(cosigners.map((cosigner) => cosigner.address))
  const entries = new Map<string, BatchSigningData['signers'][number]>()
  for (const signer of signingData.signers) {
    if (!expected.has(signer.account)) {
      throw new BatchSigningMismatchError(
        `Ripple Custody asked for a Batch signature from ${signer.account}, ` +
          'which has no transaction in this Batch. Nothing was signed.',
        signer.account,
      )
    }
    entries.set(signer.account, signer)
  }
  for (const address of expected) {
    const signer = entries.get(address)
    if (signer === undefined) {
      throw new BatchSigningMismatchError(
        `Ripple Custody returned no signing payload for ${address}, which ` +
          'has a transaction in this Batch. Nothing was signed.',
        address,
      )
    }
    if (
      signer.signingPayload.toUpperCase() !==
      batchSigningPayload(batch, address)
    ) {
      throw new BatchSigningMismatchError(
        `The Batch Ripple Custody built is not the one described: the bytes ` +
          `it asks ${address} to sign differ from the ones computed from ` +
          'these operations. Nothing was signed.',
        address,
      )
    }
  }
  return entries
}

/**
 * Convert a co-signature to the shape Custody's Batch operation carries.
 *
 * @param signature - The co-signature, as the client library shapes it.
 * @param participant - How Custody named this co-signer in its signing data.
 * @returns Custody's batch signer.
 * @throws {@link SignerCapabilityError} for a multi-signed co-signature, which
 * Custody's Batch operation cannot carry.
 */
export function toCustodyBatchSigner(
  signature: BatchSigner,
  participant: CustodyBatchSigner['participant'],
): CustodyBatchSigner {
  const {
    Account: account,
    SigningPubKey: publicKey,
    TxnSignature,
  } = signature.BatchSigner
  if (publicKey === undefined || TxnSignature === undefined) {
    throw new SignerCapabilityError(
      `${account} co-signed the Batch with a multi-signature, which a Batch ` +
        'submitted through Ripple Custody cannot carry.',
    )
  }
  return { participant, publicKey, signature: TxnSignature }
}

/**
 * Order co-signers the way the ledger requires their signatures: ascending by
 * account id.
 *
 * @param cosigners - The co-signing accounts.
 * @returns A sorted copy.
 */
export function sortedByAccountId(cosigners: readonly Account[]): Account[] {
  return cosigners
    .map((account) => ({
      account,
      id: Buffer.from(decodeAccountID(account.address)).toString('hex'),
    }))
    .sort((left, right) => {
      if (left.id === right.id) {
        return 0
      }
      return left.id < right.id ? -1 : 1
    })
    .map((entry) => entry.account)
}

/**
 * Refuse, before anything is sent or signed, when a Custody co-signer could
 * not sign: its co-signature is a raw signature, which has to be enabled.
 *
 * @param cosigners - The co-signing accounts.
 * @throws {@link SignerCapabilityError} naming the account that cannot sign.
 */
export function assertCosignersCanSign(cosigners: readonly Account[]): void {
  for (const cosigner of cosigners) {
    if (
      cosigner.signer.kind === 'ripple-custody' &&
      !cosigner.signer.capabilities().allowRaw
    ) {
      throw new SignerCapabilityError(
        `${cosigner.address} cannot co-sign this Batch: a Ripple Custody ` +
          'account co-signs with a raw signature, and allowRawSigning is ' +
          'disabled on its signer. Nothing was signed or proposed.',
      )
    }
  }
}

/**
 * Ask one account for its co-signature.
 *
 * @param batch - The autofilled Batch.
 * @param cosigner - The co-signing account.
 * @returns Its co-signature.
 * @throws {@link SignerCapabilityError} if its signer cannot co-sign at all.
 * @throws {@link BatchCosignError} if the signer could, but did not: a
 * pending or rejected approval must not read as the Batch being pending.
 */
export async function collectCosignature(
  batch: Batch,
  cosigner: Account,
): Promise<BatchSigner> {
  let signature: BatchSigner | undefined
  try {
    signature = await cosigner.signer.signBatch?.({ batch, account: cosigner })
  } catch (error) {
    if (
      error instanceof SignerCapabilityError ||
      error instanceof UnsupportedInVersionError
    ) {
      throw error
    }
    throw new BatchCosignError(cosigner.address, error)
  }
  if (signature === undefined) {
    throw new SignerCapabilityError(
      `${cosigner.address}'s signer cannot co-sign a Batch.`,
    )
  }
  return signature
}

/** Inputs for {@link cosignBatchWithManifest}. */
export interface CosignBatchOptions {
  /** The custodian's construction state. */
  readonly state: RippleCustodyState

  /** The Batch and the account to co-sign it for. */
  readonly request: BatchSignRequest

  /** The Custody account UUID of the co-signing account. */
  readonly accountId: string
}

/**
 * Build the signed `v0_SignManifest` intent that has a Custody account's key
 * sign its Batch co-signing payload.
 *
 * @param options - The state, the request and the account id.
 * @param payload - The co-signing payload, hex.
 * @returns The signed intent body.
 */
async function buildCosignManifest(
  options: CosignBatchOptions,
  payload: string,
): ReturnType<typeof buildSignManifestIntentBody> {
  const { state, request, accountId } = options
  const { batch, account } = request
  return buildSignManifestIntentBody(
    state.intentSigner,
    {
      transactionType: 'Batch',
      purpose: 'Batch co-signature',
      account: account.address,
      submitter: batch.Account,
      operations: String(batch.RawTransactions.length),
      // What this account's signature authorizes: its own operations.
      ...describeOperations(batch, account.address),
    },
    {
      domainId: state.domainId,
      authorUserId: state.authorUserId,
      accountId,
      ledgerId: account.ledgerId,
      preimageBase64: Buffer.from(payload, 'hex').toString('base64'),
    },
  )
}

/**
 * Whether a signature over a payload verifies against a public key. A
 * signature too malformed to check counts as not verifying.
 *
 * @param payload - The signed bytes, hex.
 * @param signature - The signature, hex.
 * @param publicKey - The signer's public key, hex.
 * @returns `true` only for a valid signature.
 */
function isValidSignature(
  payload: string,
  signature: string,
  publicKey: string,
): boolean {
  try {
    return verifyKeypairSignature(payload, signature, publicKey)
  } catch {
    return false
  }
}

/**
 * Have a Custody account's key sign a co-signing payload: propose the manifest
 * intent, wait for it to execute, then wait for the vault's signature.
 *
 * @param options - The state, the request and the account id.
 * @param payload - The co-signing payload, hex.
 * @returns The signature, uppercase hex.
 */
async function signThroughManifest(
  options: CosignBatchOptions,
  payload: string,
): Promise<string> {
  const { state, accountId } = options
  const body = await buildCosignManifest(options, payload)
  await state.client.post('/v1/intents', body)

  const manifestId = body.request.id
  await pollIntentUntilExecuted({
    client: state.client,
    domainId: state.domainId,
    intentId: manifestId,
    timeoutMs: state.defaultTimeoutMs,
  })
  return base64ToUpperHex(
    await fetchManifestSignature(state, {
      accountId,
      manifestId,
      timeoutMs: state.defaultTimeoutMs,
    }),
  )
}

/**
 * Co-sign a Batch for a Custody account.
 *
 * Custody has no governed operation for a co-signature: the account's key
 * signs the co-signing payload as an opaque manifest, which Custody's transfer
 * policies and approval rules cannot inspect. It is therefore only done when
 * raw signing was explicitly enabled.
 *
 * @param options - The state, the request and the account id.
 * @returns The co-signature, as the client library shapes it.
 * @throws {@link SignerCapabilityError} if raw signing is disabled.
 * @throws {@link UnsupportedInVersionError} if the instance cannot sign a
 * manifest.
 */
export async function cosignBatchWithManifest(
  options: CosignBatchOptions,
): Promise<BatchSigner> {
  const { state, request, accountId } = options
  const { account } = request
  if (!state.allowRawSigning) {
    throw new SignerCapabilityError(
      `RippleCustody cannot co-sign a Batch for ${account.address}: a ` +
        'co-signature is signed as an opaque payload, and allowRawSigning is ' +
        'disabled. Enable allowRawSigning on this signer (Custody then signs ' +
        'bytes its transfer policies and approval rules cannot inspect), or ' +
        'keep this account out of Batches other accounts submit.',
    )
  }
  state.versionGuard.assertRawSigning('Batch')

  const signingPubKey = await resolveSigningPublicKey(
    state.client,
    state.domainId,
    accountId,
  )
  const payload = batchSigningPayload(request.batch, account.address)
  const signature = await signThroughManifest(options, payload)
  // Check it here, before a governed Batch intent is spent on a signature the
  // ledger would refuse.
  if (!isValidSignature(payload, signature, signingPubKey)) {
    throw new SignerCapabilityError(
      `Ripple Custody returned a co-signature for ${account.address} that ` +
        'does not verify against its public key. Nothing was proposed.',
    )
  }
  return {
    BatchSigner: {
      Account: account.address,
      SigningPubKey: signingPubKey,
      TxnSignature: signature,
    },
  }
}

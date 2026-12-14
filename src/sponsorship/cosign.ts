import { decode, encode, hashes } from 'xrpl'
import type { Transaction } from 'xrpl'

import type { SignedEnvelope, SubmissionContext } from '../domain/index.js'
import { SignerCapabilityError } from '../errors.js'

/**
 * What a co-signed transaction carries in `SponsorSignature` until the sponsor
 * signs. The field is not signed over, so the account's signature does not
 * change when it is replaced; it is there because the protocol validator
 * requires the field on some transactions (moving an account's base reserve)
 * before anyone has signed.
 */
export const PENDING_SPONSOR_SIGNATURE = Object.freeze({
  SigningPubKey: '',
  TxnSignature: '',
})

/**
 * Add the sponsor's co-signature to a transaction the account has signed,
 * when the submission needs one (see `SubmissionContext.sponsorCosigner`).
 * The sponsor signs after the account, over the same transaction, and its
 * signature replaces {@link PENDING_SPONSOR_SIGNATURE}.
 *
 * @param envelope - The account-signed transaction.
 * @param ctx - The submission context.
 * @returns The envelope, co-signed when needed; otherwise unchanged.
 * @throws {@link SignerCapabilityError} if the sponsor's signer cannot co-sign.
 */
export async function withSponsorSignature(
  envelope: SignedEnvelope,
  ctx: SubmissionContext,
): Promise<SignedEnvelope> {
  const cosigner = ctx.sponsorCosigner
  if (cosigner === undefined) {
    return envelope
  }
  const { signAsSponsor } = cosigner.signer
  if (signAsSponsor === undefined) {
    throw new SignerCapabilityError(
      `The ${cosigner.signer.kind} signer of ${cosigner.address} cannot ` +
        'co-sign as a sponsor.',
    )
  }
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Decoded from a blob just signed.
  const decoded = decode(envelope.txBlob) as unknown as Transaction
  // The sponsor signs the transaction without the placeholder.
  const { SponsorSignature: _pending, ...transaction } = decoded
  const sponsorSignature = await signAsSponsor.call(cosigner.signer, {
    transaction,
    account: cosigner,
  })
  const txBlob = encode({ ...transaction, SponsorSignature: sponsorSignature })
  return { txBlob, hash: hashes.hashSignedTx(txBlob) }
}

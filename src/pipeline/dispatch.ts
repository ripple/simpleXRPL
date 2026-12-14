import type { Account, Custodian, TransactorType } from '../domain/index.js'
import { SignerCapabilityError } from '../errors.js'

/** The concrete route a write takes once dispatched. */
export type SubmissionPath =
  | 'local'
  | 'external'
  | 'ripple-native'
  | 'ripple-raw'
  | 'palisade-native'
  | 'palisade-raw'

/** What else about a write decides its path. */
export interface DispatchOptions {
  /** The write names a sponsor (`Sponsor` / `SponsorFlags`). */
  readonly sponsored?: boolean
}

/**
 * Choose the path for a transaction on a resolved account. Local signs
 * everything; a custodian uses its native operation when the transactor is in
 * its capability set, else the raw fallback when enabled, else it is rejected.
 *
 * @param account - The resolved source account.
 * @param transactor - The XRPL transaction type being dispatched.
 * @param options - Whether the write is sponsored.
 * @returns The chosen submission path.
 * @throws {@link SignerCapabilityError} if the custodian can neither natively
 *   nor raw-sign the transactor.
 */
export function dispatch(
  account: Account,
  transactor: TransactorType,
  options?: DispatchOptions,
): SubmissionPath {
  const { signer } = account
  if (signer.kind === 'local') {
    return 'local'
  }
  // External (KMS/HSM) is a local-family signer: it signs any transactor and
  // submits through the shared ledger, so it needs no capability gating.
  if (signer.kind === 'external') {
    return 'external'
  }

  return custodianPath(signer, transactor, options?.sponsored ?? false)
}

/**
 * Choose a custodian's path: its native operation when it has one that can
 * carry the write, else the raw fallback when enabled.
 *
 * @param signer - The account's custodian (Ripple Custody or Palisade).
 * @param transactor - The XRPL transaction type.
 * @param sponsored - Whether the write names a sponsor.
 * @returns The path.
 * @throws {@link SignerCapabilityError} if neither is available.
 */
function custodianPath(
  signer: Custodian,
  transactor: TransactorType,
  sponsored: boolean,
): SubmissionPath {
  const capabilities = signer.capabilities()
  const isRipple = signer.kind === 'ripple-custody'
  // Palisade's native operations have no slot for a sponsor, so a sponsored
  // write is signed raw there. Ripple Custody's carry one.
  const nativeCarriesIt = isRipple || !sponsored
  if (capabilities.nativeOps.has(transactor) && nativeCarriesIt) {
    return isRipple ? 'ripple-native' : 'palisade-native'
  }
  if (capabilities.allowRaw) {
    return isRipple ? 'ripple-raw' : 'palisade-raw'
  }
  const what = nativeCarriesIt ? transactor : `a sponsored ${transactor}`
  throw new SignerCapabilityError(
    `${signer.kind} cannot sign ${what}. Enable raw signing on this ` +
      'custodian, or use a different signer for this account.',
  )
}

/**
 * Whether the path submits through the custodian's own network rather than the
 * shared ledger.
 *
 * @param path - The dispatched submission path.
 * @returns `true` for the native custody paths.
 */
export function isNativePath(path: SubmissionPath): boolean {
  return path === 'ripple-native' || path === 'palisade-native'
}

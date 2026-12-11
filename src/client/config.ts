import type { Custodian } from '../domain/index.js'
import type { LedgerPort } from '../ports/index.js'

/**
 * Configuration for {@link SimpleXRPL.init}. Custodians are pre-constructed and
 * already authenticated (each via its own `create()` / `fromEnv()`); `init`
 * only binds them to a network and builds the account index.
 */
export interface SimpleXRPLConfig {
  /** The xrpld endpoint (`ws(s)://` or `http(s)://`). */
  readonly xrpldUrl: string

  /** Faucet endpoint, used on test networks only. */
  readonly faucetUrl?: string

  /**
   * Pre-constructed custodians. Omit for a no-signer client that can still read
   * the ledger; write operations then throw `NoSignerError` until a signer is added.
   */
  readonly signers?: readonly Custodian[]

  /** The default signer for operations called without an explicit account. Defaults to `signers[0]`. */
  readonly primarySigner?: Custodian

  /**
   * Confidential key seeds by account r-address, for accounts that use
   * confidential token balances. A confidential key is separate from the
   * account's signing key, and is held in this process for an account signed
   * locally or by an external (KMS/HSM) signer. Generate one with
   * `account.createConfidentialKey`. A Ripple Custody account needs no entry:
   * Custody keeps that account's key itself.
   */
  readonly confidentialKeys?: Readonly<Record<string, string>>

  /**
   * Ledger connection used for reads, autofill, and Local/raw submission.
   * Defaults to an `XrplLedger` built from `xrpldUrl`; inject a fake in tests.
   */
  readonly ledger?: LedgerPort
}

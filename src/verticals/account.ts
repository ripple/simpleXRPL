import { AccountSetAsfFlags, Wallet } from 'xrpl'
import type { AccountSet, DepositPreauth, SetRegularKey } from 'xrpl'

import { listBatches } from '../batch/history.js'
import type { BatchListParams, BatchListResult } from '../batch/types.js'
import {
  provisionSignerKey,
  signerHeldAccount,
} from '../confidential/guards.js'
import { generateConfidentialSeed } from '../confidential/keys.js'
import type {
  ConfidentialKeyCredentials,
  ConfidentialKeyStore,
} from '../confidential/keys.js'
import type { SubmissionResult } from '../domain/index.js'
import {
  ConfidentialKeyError,
  IntentValidationError,
  SimpleXRPLError,
} from '../errors.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'
import { partyRefsOf, resolveOptionalParty } from '../pipeline/party.js'
import { listAccountOffers } from '../reads/offers.js'
import type { ListOffersResult } from '../reads/offers.js'
import { readAccountAddress } from '../reads/read-helpers.js'

import { activateAccount } from './account.activate.js'
import { listSponsoredEntries, retrieveAccount } from './account.reads.js'
import { listSponsoringEntries } from './account.sponsoring.js'
import type {
  AccountActivateOptions,
  AccountActivateParams,
  AccountCredentials,
  AccountFundParams,
  AccountListOffersParams,
  AccountListSponsoredParams,
  AccountListSponsoredResult,
  AccountListSponsoringParams,
  AccountListSponsoringResult,
  AccountRetrieveParams,
  AccountRetrieveResult,
  AccountSetParams,
  AccountWriteOptions,
  BindConfidentialKeyParams,
  BoundConfidentialKey,
  CreateConfidentialKeyParams,
  DepositPreauthParams,
  SetRegularKeyParams,
} from './account.types.js'
import { percentToTransferRate } from './fee.js'
import { toHex } from './hex.js'

/** Maps each named `Account.set` flag to its `AccountSetAsfFlags` value. */
const FLAG_MAP: ReadonlyArray<readonly [keyof AccountSetParams, number]> = [
  ['noFreeze', AccountSetAsfFlags.asfNoFreeze],
  ['clawbackEnabled', AccountSetAsfFlags.asfAllowTrustLineClawback],
  ['trustLineLocking', AccountSetAsfFlags.asfAllowTrustLineLocking],
  ['disableMaster', AccountSetAsfFlags.asfDisableMaster],
  ['requireAuth', AccountSetAsfFlags.asfRequireAuth],
  ['requireDest', AccountSetAsfFlags.asfRequireDest],
  ['defaultRipple', AccountSetAsfFlags.asfDefaultRipple],
  ['globalFreeze', AccountSetAsfFlags.asfGlobalFreeze],
  ['disallowXRP', AccountSetAsfFlags.asfDisallowXRP],
]

/**
 * The Account vertical: account settings, regular key, and deposit preauth.
 * Named `AccountVertical` to avoid colliding with the `Account` record type;
 * reached as `client.account`.
 */
export class AccountVertical {
  private readonly host: SubmissionHost

  /**
   * Construct the Account vertical.
   *
   * @param host - The client the pipeline runs against.
   */
  public constructor(host: SubmissionHost) {
    this.host = host
  }

  /**
   * Generate a new XRPL keypair locally and register it so it can be funded and
   * used right away. Nothing is written to the ledger until the account is
   * funded; store the returned `seed` securely (it is the only way to control
   * the account). Use this only to mint an additional account outside of
   * `SimpleXRPL.init`.
   *
   * @returns The new account's address, public key, private key, and seed.
   * @throws {@link SimpleXRPLError} if key generation yields no seed.
   */
  public create(): AccountCredentials {
    const wallet = Wallet.generate()
    if (wallet.seed === undefined) {
      throw new SimpleXRPLError('Wallet.generate did not return a seed')
    }
    this.host.registerLocalAccount(wallet.seed)
    return {
      address: wallet.classicAddress,
      publicKey: wallet.publicKey,
      privateKey: wallet.privateKey,
      seed: wallet.seed,
    }
  }

  /**
   * Create a confidential key for an account, so it can use confidential
   * token balances. Nothing is written to the ledger: the public key is
   * registered by the account's first `token.convertToConfidential`, or by
   * `token.issue` / `token.enableConfidential` when the account is an issuer.
   *
   * A confidential key is separate from the account's signing key. Who holds
   * it depends on the account's signer:
   *
   * - **Local and external (KMS/HSM) signers:** the key is generated and
   *   bound on this client. Store the returned `seed` securely and pass it
   *   back at the next start (`confidentialKeys` at init, or
   *   `bindConfidentialKey`): it is the only thing that can spend or read the
   *   account's confidential balances, and a key registered on the ledger
   *   cannot be replaced.
   * - **Ripple Custody:** Custody creates and keeps the key, through a
   *   governed intent that may wait for an approval. No `seed` is returned.
   *   An account that already has a key gets that key back.
   *
   * @param params - The account (default: the primary signer's account).
   * @returns The account, the key's public half, and its seed when this
   *   client holds the key.
   * @throws {@link ConfidentialKeyError} if the account already has a key
   *   bound on this client.
   * @throws {@link IntentPendingError} if Ripple Custody's intent is still
   *   waiting for an approval; call again once it has executed.
   */
  public async createConfidentialKey(
    params?: CreateConfidentialKeyParams,
  ): Promise<ConfidentialKeyCredentials> {
    const account = readAccountAddress(this.host, params?.account)
    const custodial = signerHeldAccount(this.host, account)
    if (custodial !== undefined) {
      return { account, publicKey: await provisionSignerKey(custodial) }
    }
    const keys = confidentialKeysOf(this.host)
    if (keys.get(account) !== undefined) {
      throw new ConfidentialKeyError(
        `Account ${account} already has a confidential key bound. A key ` +
          'registered on the ledger cannot be replaced, so a second one is ' +
          'not generated.',
      )
    }
    const seed = generateConfidentialSeed()
    return { account, publicKey: keys.bind(account, seed), seed }
  }

  /**
   * Bind an existing confidential key to an account on this client, from the
   * seed `createConfidentialKey` returned. The same as passing it in
   * `confidentialKeys` at init. The account does not need a signer here: an
   * auditor binds its key to read balances and never signs anything.
   *
   * @param params - The seed and the account (default: the primary signer's).
   * @returns The account and the key's public half.
   * @throws {@link ConfidentialKeyError} if the seed is invalid, the account
   *   already has a different key bound, or the account's signer holds its
   *   confidential key itself, as Ripple Custody does.
   */
  public bindConfidentialKey(
    params: BindConfidentialKeyParams,
  ): BoundConfidentialKey {
    const account = readAccountAddress(this.host, params.account)
    const custodial = signerHeldAccount(this.host, account)
    if (custodial !== undefined) {
      throw new ConfidentialKeyError(
        `Account ${account} is held by a ${custodial.signer.kind} signer, ` +
          'which keeps the confidential key itself and takes none from ' +
          'outside. Create the key with account.createConfidentialKey.',
      )
    }
    return {
      account,
      publicKey: confidentialKeysOf(this.host).bind(account, params.seed),
    }
  }

  /**
   * Read an account's on-chain state — XRP balance, sequence, owner count,
   * flags, sponsorship counts, and the reserve it must keep. No signer
   * required; pass `account` or default to the primary.
   *
   * @param params - The account to read (default: the primary signer's account).
   * @returns The point-in-time account snapshot.
   */
  public async retrieve(
    params?: AccountRetrieveParams,
  ): Promise<AccountRetrieveResult> {
    return retrieveAccount(this.host, params)
  }

  /**
   * List the ledger entries an account owns whose reserve another account
   * holds (trust lines, MPTokens, credentials...). No signer required.
   *
   * @param params - The account (default: the primary signer's account).
   * @returns Each entry's type, index, and sponsor, with the entry itself.
   */
  public async listSponsored(
    params?: AccountListSponsoredParams,
  ): Promise<AccountListSponsoredResult> {
    return listSponsoredEntries(this.host, params)
  }

  /**
   * List the entries and accounts whose reserve an account holds as their
   * sponsor. No signer required.
   *
   * Experimental. This read uses the `account_sponsoring` method, which is
   * proposed alongside the amendment and which no server serves yet, so for
   * now it throws. xrpld keeps no index from a sponsor to what it sponsors
   * (its `account.retrieve` counts are all it records), so the method is
   * expected on Clio servers, and the response shape may still change.
   *
   * @param params - The sponsor (default: the primary signer's account), and
   * optional `type` and `deletionBlockersOnly` filters.
   * @returns Each entry's type, index, and owner, with the entry itself.
   * @throws {@link SimpleXRPLError} if the server does not serve it.
   */
  public async listSponsoring(
    params?: AccountListSponsoringParams,
  ): Promise<AccountListSponsoringResult> {
    return listSponsoringEntries(this.host, params)
  }

  /**
   * List the open DEX offers placed by an account. No signer required.
   *
   * @param params - The account (default: the primary signer's account).
   * @returns The shaped offers (composable into `iou.buyOffer`/`sellOffer`).
   */
  public async listOffers(
    params?: AccountListOffersParams,
  ): Promise<ListOffersResult> {
    return listAccountOffers(
      this.host,
      readAccountAddress(this.host, params?.account),
    )
  }

  /**
   * List Batches an account submitted, newest first. No signer required. Each
   * entry is a summary; `client.batch.retrieve` reads what happened to a
   * Batch's inner transactions.
   *
   * The ledger has no index of an account's Batches, so this reads the
   * account's transactions, newest first, and keeps the Batches. It reads
   * until it has `limit` of them or reaches the oldest transaction the server
   * holds for the account, so the number of requests grows with how active
   * the account is. A server that keeps only part of the ledger history does
   * not hold the account's oldest transactions. If it stopped at `limit` with
   * history left, the result carries a `cursor`; pass it back to read the
   * Batches that come next:
   *
   * ```ts
   * let page = await client.account.listBatches()
   * while (page.cursor !== undefined) {
   *   page = await client.account.listBatches({ cursor: page.cursor })
   * }
   * ```
   *
   * @param params - The account (default: the primary signer's account), the
   * most Batches to return (default: 20), and a cursor to continue from.
   * @returns The Batches' hashes and summaries, and a cursor if more may exist.
   * @throws {@link SimpleXRPLError} if `limit` is not a positive whole
   * number, `cursor` is not one this method returned for this account, or the
   * server no longer holds the cursor's ledger.
   */
  public async listBatches(params?: BatchListParams): Promise<BatchListResult> {
    return listBatches(this.host, params)
  }

  /**
   * Fund a created account via the network faucet (testnet/devnet), then enable
   * rippling (`defaultRipple`). The account must be one this client can sign for
   * (e.g. from {@link create}).
   *
   * @param params - The destination address to fund.
   * @param options - Fee override for the follow-up settings transaction.
   * @returns The result of the `defaultRipple` settings change.
   * @throws {@link SimpleXRPLError} if the ledger exposes no faucet.
   */
  public async fund(
    params: AccountFundParams,
    options?: AccountWriteOptions,
  ): Promise<SubmissionResult<undefined>> {
    if (this.host.ledger.fundViaFaucet === undefined) {
      throw new SimpleXRPLError(
        'Account.fund requires a faucet-capable ledger (testnet/devnet). ' +
          'Use Account.activate to fund from an operator account instead.',
      )
    }
    // Call as a method so the ledger keeps its `this` binding.
    await this.host.ledger.fundViaFaucet(params.destination)
    return this.set(
      { defaultRipple: true },
      {
        from: params.destination,
        fee: options?.fee,
        sponsor: options?.sponsor,
        dryRun: options?.dryRun,
      },
    )
  }

  /**
   * Activate a created account by sending it XRP from the operator (primary)
   * account, then enable rippling. The any-network counterpart to {@link fund};
   * the account must be signable by this client (e.g. from {@link create}).
   *
   * With `sponsored: true` the operator keeps the new account's base reserve
   * instead of sending it: the account is created holding 1 drop, with the
   * operator as its sponsor, and the operator's own reserve grows by one base
   * reserve while it sponsors the account. The `defaultRipple` step is then
   * skipped unless asked for, and when it runs the operator pays its fee.
   *
   * With the `sponsor` option instead, the sponsor pays the fee of both
   * transactions. The settings change is the new account's own write, and a
   * new account has no budget, so the sponsor must be able to co-sign it:
   * one of this client's accounts, on a local or external signer, as the new
   * account must be. That is checked before the payment is sent.
   *
   * @param params - The destination, the XRP amount, and whether the operator
   * sponsors the account (see {@link AccountActivateParams}).
   * @param options - Fee override for the transactions, and quarantine
   * auto-release for the funding payment (see {@link AccountActivateOptions}).
   * @returns The result of the `defaultRipple` settings change (of the funding
   * payment when that step is skipped), carrying any
   * `quarantineReleaseIntentIds` proposed for the funding payment.
   * @throws {@link IntentValidationError} if `sponsored` is set and the
   * destination already exists, or is combined with the `sponsor` option.
   * @throws {@link SignerCapabilityError} if a sponsor must co-sign the
   * settings change and cannot.
   * @throws {@link MultiStepFailureError} if the settings change fails after
   * the payment landed; it carries the payment's result.
   */
  public async activate(
    params: AccountActivateParams,
    options?: AccountActivateOptions,
  ): Promise<SubmissionResult<undefined>> {
    return activateAccount(this.host, {
      params,
      options,
      setDefaultRipple: async (setOptions) =>
        this.set({ defaultRipple: true }, setOptions),
    })
  }

  /**
   * Update account settings. Flags are named booleans (`true` enables, `false`
   * disables); `transferRate`, `tickSize`, and `domain` are set directly. At
   * least one parameter is required.
   *
   * @param params - The settings to change.
   * @param options - Source account and fee override.
   * @returns The submission result.
   * @throws {@link SimpleXRPLError} if no parameter is given, or more than one
   *   flag is toggled in the same direction (an `AccountSet` limitation).
   */
  public async set(
    params: AccountSetParams,
    options?: AccountWriteOptions,
  ): Promise<SubmissionResult<undefined>> {
    const { from, fee, dryRun, idempotencyKey, sponsor } = options ?? {}
    const account = this.host.resolveAccount(from)
    const { setFlag, clearFlag } = resolveFlags(params)
    const tx: AccountSet = {
      TransactionType: 'AccountSet',
      Account: account.address,
    }
    if (setFlag !== undefined) {
      tx.SetFlag = setFlag
    }
    if (clearFlag !== undefined) {
      tx.ClearFlag = clearFlag
    }
    if (params.transferRate !== undefined) {
      tx.TransferRate = percentToTransferRate(params.transferRate)
    }
    if (params.tickSize !== undefined) {
      tx.TickSize = params.tickSize
    }
    if (params.domain !== undefined) {
      tx.Domain = toHex(params.domain)
    }
    // Only TransactionType + Account means nothing was set.
    if (Object.keys(tx).length === 2) {
      throw new SimpleXRPLError('Account.set requires at least one parameter')
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee,
      dryRun,
      idempotencyKey,
      sponsor,
    })
    return withIntent(result, undefined)
  }

  /**
   * Set or remove the account's regular key.
   *
   * @param params - The regular key to set; omit to remove it.
   * @param options - Source account and fee override.
   * @returns The submission result.
   * @throws {@link SignerCapabilityError} if `regularKey` is a Ripple Custody
   * reference and the source account is not a Ripple Custody account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist, or is an endpoint that carries a destination tag.
   */
  public async setRegularKey(
    params: SetRegularKeyParams = {},
    options?: AccountWriteOptions,
  ): Promise<SubmissionResult<undefined>> {
    const account = this.host.resolveAccount(options?.from)
    const tx: SetRegularKey = {
      TransactionType: 'SetRegularKey',
      Account: account.address,
    }
    // No custodian operation names a regular key by reference: it is
    // resolved to the address the transaction takes.
    const regularKey = await resolveOptionalParty(
      account,
      params.regularKey,
      'regularKey',
    )
    if (regularKey?.destinationTag !== undefined) {
      // A tag marks an address many parties share (an exchange's deposit
      // address, say): its key holder is not who the endpoint stands for.
      throw new IntentValidationError(
        '`regularKey` names a Ripple Custody endpoint with a destination ' +
          `tag (${regularKey.destinationTag}), which marks a shared address: ` +
          'its key would be able to sign for this account. Pass the address ' +
          'itself if that is intended.',
      )
    }
    if (regularKey !== undefined) {
      tx.RegularKey = regularKey.address
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
    })
    return withIntent(result, undefined)
  }

  /**
   * Grant or revoke deposit preauthorization for another account.
   *
   * @param params - The account to authorize or unauthorize.
   * @param options - Source account and fee override.
   * @returns The submission result.
   * @throws {@link SignerCapabilityError} if `authorize` or `unauthorize` is a
   * Ripple Custody reference and the source account is not a Ripple Custody
   * account.
   * @throws {@link IntentValidationError} if a Ripple Custody reference does not
   * exist.
   * @throws {@link PartyMismatchError} if the transaction landed on another
   * party than the reference resolved to.
   */
  public async depositPreauth(
    params: DepositPreauthParams,
    options?: AccountWriteOptions,
  ): Promise<SubmissionResult<undefined>> {
    const account = this.host.resolveAccount(options?.from)
    const tx: DepositPreauth = {
      TransactionType: 'DepositPreauth',
      Account: account.address,
    }
    const authorize = await resolveOptionalParty(
      account,
      params.authorize,
      'authorize',
    )
    const unauthorize = await resolveOptionalParty(
      account,
      params.unauthorize,
      'unauthorize',
    )
    if (authorize !== undefined) {
      tx.Authorize = authorize.address
    }
    if (unauthorize !== undefined) {
      tx.Unauthorize = unauthorize.address
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      sponsor: options?.sponsor,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
      partyRefs: partyRefsOf({
        Authorize: authorize,
        Unauthorize: unauthorize,
      }),
    })
    return withIntent(result, undefined)
  }
}

/**
 * Translate the named boolean flags into `SetFlag`/`ClearFlag` values. A single
 * `AccountSet` enables at most one flag and disables at most one.
 *
 * @param params - The account-set parameters.
 * @returns The resolved flag to enable and/or disable.
 * @throws {@link SimpleXRPLError} if more than one flag is toggled the same way.
 */
function resolveFlags(params: AccountSetParams): {
  setFlag?: number
  clearFlag?: number
} {
  let setFlag: number | undefined
  let clearFlag: number | undefined
  for (const [name, flag] of FLAG_MAP) {
    const value = params[name]
    if (value === true) {
      if (setFlag !== undefined) {
        throw new SimpleXRPLError(
          'Account.set enables at most one flag per call; call set() once per flag',
        )
      }
      setFlag = flag
    } else if (value === false) {
      if (clearFlag !== undefined) {
        throw new SimpleXRPLError(
          'Account.set disables at most one flag per call; call set() once per flag',
        )
      }
      clearFlag = flag
    }
  }
  return { setFlag, clearFlag }
}

/**
 * The confidential key store of the client a vertical runs against.
 *
 * @param host - The client.
 * @returns The store.
 * @throws {@link ConfidentialKeyError} if the host holds no keys.
 */
function confidentialKeysOf(host: SubmissionHost): ConfidentialKeyStore {
  const keys = host.confidentialKeys
  if (keys === undefined) {
    throw new ConfidentialKeyError('Confidential keys cannot be bound here.')
  }
  return keys
}

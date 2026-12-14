import { Batch } from '../batch/index.js'
import { ConfidentialKeyStore } from '../confidential/index.js'
import { LocalSigner } from '../custodians/local/index.js'
import { RippleCustody } from '../custodians/ripple/index.js'
import type { Account, AccountSelector, Custodian } from '../domain/index.js'
import {
  AccountNotFoundError,
  IntentValidationError,
  NoSignerError,
  SimpleXRPLError,
} from '../errors.js'
import { XrplLedger } from '../ledger/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import type { LedgerPort } from '../ports/index.js'
import {
  AccountVertical,
  Credential,
  Domain,
  IOU,
  Sponsorship,
  Token,
  XRP,
} from '../verticals/index.js'

import { assertDistinctTenants, buildAccountIndex } from './account-index.js'
import type { SimpleXRPLConfig } from './config.js'
import { IntentInspector } from './intent-inspector.js'

/** The network a client is bound to. */
export interface NetworkInfo {
  /** The xrpld endpoint (`ws(s)://` or `http(s)://`). */
  readonly xrpldUrl: string

  /** Faucet endpoint, used on test networks only. */
  readonly faucetUrl?: string

  /**
   * The connected node's XRPL network id (`server_info` `network_id`: Mainnet
   * 0, Testnet 1, Devnet 2), resolved at init when a custodian record is
   * network-scoped. `undefined` when no record needed it (so it was never
   * probed) or the probe could not reach the node.
   */
  readonly networkId?: number
}

/**
 * Ask a node for its XRPL network id via `server_info`. Best-effort: a node
 * that can't be reached or that omits the field yields `undefined`, so account
 * binding can fall back rather than fail on the probe alone.
 *
 * @param ledger - The ledger connection to query.
 * @returns The node's network id, or `undefined` if unavailable.
 */
async function queryNetworkId(ledger: LedgerPort): Promise<number | undefined> {
  try {
    const info = await ledger.request<{
      result: { info: { network_id?: number } }
    }>({ command: 'server_info' })
    return info.result.info.network_id
  } catch {
    return undefined
  }
}

/**
 * Close a ledger connection, ignoring a failure to do so: it runs while another
 * error is already on its way to the caller, and that one is the one to report.
 *
 * @param ledger - The ledger to close, if one was opened.
 */
async function disconnectQuietly(
  ledger: LedgerPort | undefined,
): Promise<void> {
  try {
    await ledger?.disconnect?.()
  } catch {
    // The error that got us here is the one worth reporting.
  }
}

/**
 * The runtime client. Binds a set of pre-constructed custodians to a network,
 * flattens their discovered accounts into a single address to custodian index,
 * and resolves the account an operation acts on. Constructed only via
 * {@link SimpleXRPLClient.init} (or `SimpleXRPL.init`), never with `new`.
 *
 * A client with no signers is fully usable for reads; every write path resolves
 * its custodian through the acted-on account at call time.
 */
export class SimpleXRPLClient implements SubmissionHost {
  /** The network this client is bound to. */
  public readonly network: NetworkInfo

  /** The registered custodians (0..N). */
  public readonly signers: readonly Custodian[]

  /** The default signer, used when an operation is called without an explicit account. */
  public readonly primarySigner: Custodian | undefined

  /** Native-XRP value transfers. */
  public readonly xrp: XRP

  /** Issued-currency (IOU) operations: issue, transfer, authorize, lock, offers. */
  public readonly iou: IOU

  /** Multi-Purpose Token (MPT) family. */
  public readonly token: Token

  /** On-ledger credentials (issue, accept, delete). */
  public readonly credential: Credential

  /** Permissioned domains (create, update, delete). */
  public readonly domain: Domain

  /** Account settings, regular key, and deposit preauthorization. */
  public readonly account: AccountVertical

  /** Sponsorship budgets, and moving or ending reserve sponsorship (XLS-68). */
  public readonly sponsorship: Sponsorship

  /** Several operations submitted as one Batch transaction. */
  public readonly batch: Batch

  /** Read-only observation of custodian governance intents (status/await). */
  public readonly intent: IntentInspector

  /**
   * The confidential keys bound to accounts on this client. Bind one with
   * `confidentialKeys` at init, `account.createConfidentialKey` or
   * `account.bindConfidentialKey`.
   */
  public readonly confidentialKeys: ConfidentialKeyStore

  /**
   * Poll the Ripple Custody transaction layer until the on-chain transaction
   * linked to `intentId` is confirmed, then return its MPT issuance ID.
   * `undefined` when the primary signer is not a Ripple Custody instance.
   */
  public readonly pollMptIssuanceId:
    ((intentId: string) => Promise<string>) | undefined

  /** Address to account index, rebuilt by {@link SimpleXRPLClient.refreshAccounts}. */
  private accountIndex: Map<string, Account>

  /** Lazily created from `network.xrpldUrl` when not injected. */
  private ledgerInstance: LedgerPort | undefined

  private constructor(state: {
    network: NetworkInfo
    signers: readonly Custodian[]
    primarySigner: Custodian | undefined
    accountIndex: Map<string, Account>
    ledger: LedgerPort | undefined
    confidentialKeys: ConfidentialKeyStore
  }) {
    this.network = state.network
    this.signers = state.signers
    this.primarySigner = state.primarySigner
    this.accountIndex = state.accountIndex
    this.ledgerInstance = state.ledger
    this.confidentialKeys = state.confidentialKeys
    this.xrp = new XRP(this)
    this.iou = new IOU(this)
    this.token = new Token(this)
    this.credential = new Credential(this)
    this.domain = new Domain(this)
    this.account = new AccountVertical(this)
    this.sponsorship = new Sponsorship(this)
    this.batch = new Batch(this)
    this.intent = new IntentInspector(this.signers, this.ledger)
    if (state.primarySigner instanceof RippleCustody) {
      const custody = state.primarySigner
      this.pollMptIssuanceId = async (intentId: string): Promise<string> =>
        custody.pollMptIssuanceId(intentId)
    }
  }

  /**
   * All discovered accounts, keyed by r-address.
   *
   * @returns The address to account index.
   */
  public get accounts(): ReadonlyMap<string, Account> {
    return this.accountIndex
  }

  /**
   * The ledger connection for reads, autofill, and Local/raw submission.
   * Created lazily from `network.xrpldUrl` when none was injected.
   *
   * @returns The ledger port.
   */
  public get ledger(): LedgerPort {
    this.ledgerInstance ??= new XrplLedger(
      this.network.xrpldUrl,
      this.network.faucetUrl,
    )
    return this.ledgerInstance
  }

  /**
   * Bind custodians to a network and discover their accounts. The only entry
   * point; the runtime client is never constructed via `new`.
   *
   * @param config - Network endpoints and pre-constructed custodians.
   * @returns A ready client.
   * @throws {@link DuplicateSignerError} if two signers share a kind and tenant id.
   * @throws {@link AmbiguousAccountError} if an r-address is claimed by two custodians.
   * @throws {@link NetworkMismatchError} if a signer's primary account exists only
   *   on XRPL networks other than the one `xrpldUrl` points at.
   * @throws {@link ConfidentialKeyError} if a `confidentialKeys` entry is invalid.
   */
  public static async init(
    config: SimpleXRPLConfig,
  ): Promise<SimpleXRPLClient> {
    const signers = config.signers ?? []
    assertDistinctTenants(signers)
    const confidentialKeys = ConfidentialKeyStore.fromSeeds(
      config.confidentialKeys,
    )
    const primarySigner = SimpleXRPLClient.resolvePrimary(
      signers,
      config.primarySigner,
    )
    // Materialize the ledger lazily: a setup with no network-scoped account
    // never connects, so no-signer and local-only clients stay offline at init.
    let ledger = config.ledger
    async function resolveNetworkId(): Promise<number | undefined> {
      ledger ??= new XrplLedger(config.xrpldUrl, config.faucetUrl)
      return queryNetworkId(ledger)
    }
    let built: Awaited<ReturnType<typeof buildAccountIndex>>
    try {
      built = await buildAccountIndex(signers, resolveNetworkId)
    } catch (error) {
      // No client is returned to disconnect, so a ledger opened here would keep
      // the caller's process alive. A ledger the caller passed in is theirs.
      if (config.ledger === undefined) {
        await disconnectQuietly(ledger)
      }
      throw error
    }
    const { index, networkId } = built
    return new SimpleXRPLClient({
      network: {
        xrpldUrl: config.xrpldUrl,
        faucetUrl: config.faucetUrl,
        networkId,
      },
      signers,
      primarySigner,
      accountIndex: index,
      ledger,
      confidentialKeys,
    })
  }

  /**
   * Pick the primary signer: the explicit one (which must be registered) or the
   * first signer, or `undefined` in no-signer mode.
   *
   * @param signers - The registered custodians.
   * @param explicit - An explicitly requested primary signer, if any.
   * @returns The resolved primary signer.
   * @throws {@link SimpleXRPLError} if `explicit` is not among `signers`.
   */
  private static resolvePrimary(
    signers: readonly Custodian[],
    explicit: Custodian | undefined,
  ): Custodian | undefined {
    if (explicit !== undefined && !signers.includes(explicit)) {
      throw new SimpleXRPLError(
        'primarySigner must be one of the configured signers',
      )
    }
    return explicit ?? signers[0]
  }

  /**
   * Re-discover every custodian's accounts and rebuild the index. New accounts
   * become addressable; accounts removed upstream are gone on next lookup.
   *
   * @throws {@link AmbiguousAccountError} if an r-address is claimed by two custodians.
   * @throws {@link NetworkMismatchError} if a signer's primary account exists only
   *   on XRPL networks other than the connected one.
   */
  public async refreshAccounts(): Promise<void> {
    const { index } = await buildAccountIndex(this.signers, async () =>
      queryNetworkId(this.ledger),
    )
    this.accountIndex = index
  }

  /**
   * Register a locally-signed account at runtime and index it so operations can act
   * on it immediately. Backs `Account.create`.
   *
   * @param seed - The account seed to hold a `LocalSigner` for.
   * @returns The registered account.
   */
  public registerLocalAccount(seed: string): Account {
    const signer = LocalSigner.fromSeed(seed)
    const account: Account = { address: signer.primary.address, signer }
    this.accountIndex.set(account.address, account)
    return account
  }

  /**
   * The primary signer's account address, or `undefined` in no-signer mode.
   * Reads default to this; it never throws, so queries work without a signer.
   *
   * @returns The primary account's r-address, or `undefined`.
   */
  public primaryAddress(): string | undefined {
    return this.primarySigner?.primary.address
  }

  /**
   * Resolve the account an operation acts on. With no selector, uses the primary
   * signer's primary account.
   *
   * @param selector - An address, an explicit address, a custodian's account
   *   id, or a signer/account pair.
   * @returns The resolved account.
   * @throws {@link NoSignerError} if no selector is given and no signer is configured.
   * @throws {@link AccountNotFoundError} if the address or account id is not
   *   registered, or the explicit `{ signer, account }` account is not one the
   *   signer owns.
   * @throws {@link IntentValidationError} if an account id is empty or not a
   *   string, or is given together with an address.
   * @throws {@link SimpleXRPLError} if an account id covers several addresses.
   */
  public resolveAccount(selector?: AccountSelector): Account {
    if (selector === undefined) {
      return this.lookup(this.requireSigner().primary.address)
    }
    if (typeof selector === 'string') {
      return this.lookup(selector)
    }
    if ('accountId' in selector) {
      // Checked before `address`: an id given together with an address must
      // not be dropped in favour of the address.
      if ('address' in selector) {
        throw new IntentValidationError(
          'Select the account by `address` or by `accountId`, not both.',
        )
      }
      return this.lookupByCustodianId(selector.accountId)
    }
    if ('address' in selector) {
      return this.lookup(selector.address)
    }
    // { signer, account? }: default to the signer's primary; an explicitly
    // named account must be one the signer actually owns.
    if (selector.account === undefined) {
      return this.lookup(selector.signer.primary.address)
    }
    const account = this.lookup(selector.account)
    if (account.signer !== selector.signer) {
      throw new AccountNotFoundError(selector.account)
    }
    return account
  }

  /**
   * Return the primary signer, or throw if the client has none.
   *
   * @returns The primary signer.
   * @throws {@link NoSignerError} if no signer is configured.
   */
  public requireSigner(): Custodian {
    if (this.primarySigner === undefined) {
      throw new NoSignerError(
        'No signer configured. Pass `signers` to init, or an explicit account to the operation.',
      )
    }
    return this.primarySigner
  }

  /**
   * Open the ledger connection. Optional — the ledger connects lazily on first
   * use (reads, autofill, submission), so most callers never need to call this;
   * it's useful only to pre-warm the connection. Idempotent.
   */
  public async connect(): Promise<void> {
    await this.ledger.connect?.()
  }

  /** Close the ledger connection (no-op for a ledger that manages its own). */
  public async disconnect(): Promise<void> {
    await this.ledger.disconnect?.()
  }

  /**
   * Look up an account by its custodian's own account id (a Ripple Custody
   * `accountId`), among the accounts bound on the connected network.
   *
   * @param accountId - The custodian's account id, as the caller passed it.
   * @returns The registered account.
   * @throws {@link IntentValidationError} if the id is not a non-empty string.
   * @throws {@link AccountNotFoundError} if no registered account has that id.
   * @throws {@link SimpleXRPLError} if the id covers several addresses.
   */
  private lookupByCustodianId(accountId: unknown): Account {
    // A missing id (an unset variable, say) must never match: accounts no
    // custodian holds have no custodian id either, and would all compare equal.
    if (typeof accountId !== 'string' || accountId === '') {
      throw new IntentValidationError(
        '`accountId` must be a non-empty custodian account id.',
      )
    }
    const matches = Array.from(this.accountIndex.values()).filter(
      (account) => account.custodianRef === accountId,
    )
    if (matches.length === 0) {
      throw new AccountNotFoundError(accountId)
    }
    if (matches.length > 1) {
      throw new SimpleXRPLError(
        `Account id ${accountId} covers several addresses ` +
          `(${matches.map((match) => match.address).join(', ')}); ` +
          'select the account by address.',
      )
    }
    return matches[0]
  }

  /**
   * Look up an account by r-address.
   *
   * @param address - The r-address to resolve.
   * @returns The registered account.
   * @throws {@link AccountNotFoundError} if the address is not registered.
   */
  private lookup(address: string): Account {
    const account = this.accountIndex.get(address)
    if (account === undefined) {
      throw new AccountNotFoundError(address)
    }
    return account
  }
}

import { Client } from 'xrpl'
import type {
  SubmittableTransaction,
  SubmitResponse,
  Transaction,
  TxResponse,
} from 'xrpl'

import { SimpleXRPLError } from '../errors.js'
import type { LedgerPort, LedgerRequest } from '../ports/index.js'

/** Poll interval and cap while waiting for a faucet-funded account to appear. */
const FAUCET_POLL_INTERVAL_MS = 1000
const FAUCET_POLL_ATTEMPTS = 20

/**
 * The production {@link LedgerPort}, wrapping an `xrpl` WebSocket client. Reads,
 * autofill, and Local/raw submission all flow through the one shared client.
 */
export class XrplLedger implements LedgerPort {
  private readonly client: Client

  private readonly faucetUrl: string | undefined

  /**
   * Wrap a new xrpl client bound to the given endpoint.
   *
   * @param xrpldUrl - The xrpld WebSocket endpoint.
   * @param faucetUrl - The faucet endpoint (testnet/devnet), enabling `fund`.
   */
  public constructor(xrpldUrl: string, faucetUrl?: string) {
    this.client = new Client(xrpldUrl)
    this.faucetUrl = faucetUrl
  }

  /**
   * Faucet-fund an address, resolving once it is visible on-ledger.
   *
   * @param address - The r-address to fund.
   * @throws {@link SimpleXRPLError} if no faucet is configured or funding fails.
   */
  public async fundViaFaucet(address: string): Promise<void> {
    if (this.faucetUrl === undefined) {
      throw new SimpleXRPLError(
        'This network has no faucet configured; Account.fund is testnet/devnet ' +
          'only. Use Account.activate to fund from an operator account.',
      )
    }
    const response = await fetch(this.faucetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ destination: address }),
    })
    if (!response.ok) {
      throw new SimpleXRPLError(
        `Faucet request failed with status ${response.status}`,
      )
    }
    await this.waitForAccount(address)
  }

  /**
   * Open the WebSocket connection if it is not already open. Calling this is
   * optional — every ledger operation (`autofill`, `submit`, `submitAndWait`,
   * `request`) connects lazily on first use. Idempotent.
   */
  public async connect(): Promise<void> {
    if (!this.client.isConnected()) {
      await this.client.connect()
    }
  }

  /** Close the WebSocket connection if it is open. */
  public async disconnect(): Promise<void> {
    if (this.client.isConnected()) {
      await this.client.disconnect()
    }
  }

  /**
   * Fill network-derived fields via the client's autofill.
   *
   * @param tx - The transaction to complete.
   * @param signersCount - Extra signatures the fee must cover (Batch co-signers).
   * @param sponsorSignersCount - Signatures a co-signing sponsor adds.
   * @returns The autofilled transaction.
   */
  public async autofill(
    tx: Transaction,
    signersCount?: number,
    sponsorSignersCount?: number,
  ): Promise<Transaction> {
    await this.connect()
    // A sponsor's signature costs what an extra signer does. The client prices
    // the two the same way, but warns on the console for the sponsor's, so
    // they are passed together as signers.
    const extra = (signersCount ?? 0) + (sponsorSignersCount ?? 0)
    // The SDK only ever autofills submittable transactions (verticals never
    // build pseudo-transactions); narrow for the client's stricter parameter.
    return this.client.autofill(
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- narrow to SubmittableTransaction
      tx as SubmittableTransaction,
      extra > 0 ? extra : signersCount,
    )
  }

  /**
   * Submit a signed transaction blob.
   *
   * @param signedTxBlob - The signed transaction blob (hex).
   * @returns The submit response.
   */
  public async submit(signedTxBlob: string): Promise<SubmitResponse> {
    await this.connect()
    return this.client.submit(signedTxBlob)
  }

  /**
   * Submit a signed blob and wait for a terminal ledger result.
   *
   * @param signedTxBlob - The signed transaction blob (hex).
   * @returns The transaction response.
   */
  public async submitAndWait(signedTxBlob: string): Promise<TxResponse> {
    await this.connect()
    return this.client.submitAndWait(signedTxBlob)
  }

  /**
   * Issue a raw ledger request.
   *
   * @param req - The ledger request.
   * @returns The typed response.
   */
  public async request<T>(req: LedgerRequest): Promise<T> {
    await this.connect()
    // The port exposes a generic request; xrpl types it against a per-command
    // union, so bridge the types at this single boundary.
    /* eslint-disable @typescript-eslint/consistent-type-assertions -- generic port over xrpl's per-command request typing */
    const response = await this.client.request(
      req as unknown as Parameters<Client['request']>[0],
    )
    return response as unknown as T
    /* eslint-enable @typescript-eslint/consistent-type-assertions */
  }

  /**
   * Poll `account_info` until the address exists (newly funded accounts take a
   * ledger to settle) or the attempt budget is exhausted.
   *
   * @param address - The r-address to wait for.
   * @throws {@link SimpleXRPLError} if the account never appears in time.
   */
  private async waitForAccount(address: string): Promise<void> {
    for (let attempt = 0; attempt < FAUCET_POLL_ATTEMPTS; attempt += 1) {
      try {
        // Query the *validated* ledger: the account must be finalized (not just
        // present in the in-flight ledger) before a follow-up tx can validate.
        // eslint-disable-next-line no-await-in-loop -- sequential poll by design
        await this.request({
          command: 'account_info',
          account: address,
          ledger_index: 'validated',
        })
        return
      } catch {
        // eslint-disable-next-line no-await-in-loop -- sequential poll by design
        await new Promise((resolve) => {
          setTimeout(resolve, FAUCET_POLL_INTERVAL_MS)
        })
      }
    }
    throw new SimpleXRPLError(
      `Faucet-funded account ${address} did not appear on-ledger in time`,
    )
  }
}

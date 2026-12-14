import BigNumber from 'bignumber.js'
import { SponsorshipSetFlags, SponsorshipTransferFlags } from 'xrpl'
import type { SponsorshipSet, SponsorshipTransfer } from 'xrpl'

import type { Account, SubmissionResult } from '../domain/index.js'
import { IntentValidationError } from '../errors.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'
import { dropsToXrpString, ledgerEntryNode } from '../reads/read-helpers.js'
import { readBudget } from '../sponsorship/resolve.js'
import type {
  SponsorshipCreateParams,
  SponsorshipDeleteParams,
  SponsorshipEndIntent,
  SponsorshipEndParams,
  SponsorshipListParams,
  SponsorshipListResult,
  SponsorshipResult,
  SponsorshipRetrieveParams,
  SponsorshipRetrieveResult,
  SponsorshipTransferIntent,
  SponsorshipTransferOptions,
  SponsorshipTransferParams,
  SponsorshipUpdateParams,
  SponsorshipWriteOptions,
} from '../sponsorship/types.js'

import { retrieveAccount, sponsorOfOwnSide } from './account.reads.js'
import { buildCreate, buildUpdate } from './sponsorship.helpers.js'
import { listSponsorships, retrieveSponsorship } from './sponsorship.reads.js'

/** 1 XRP = 10^6 drops. */
const XRP_DECIMALS = 6

/**
 * The Sponsorship vertical (XLS-68): budgets a sponsor funds so another
 * account's writes need no signature from it, and the moving and ending of
 * reserve sponsorship on accounts and ledger entries. Reached as
 * `client.sponsorship`.
 *
 * Paying for a single write is not here: every write takes a `sponsor`
 * option (see `SponsorOption`).
 */
export class Sponsorship {
  private readonly host: SubmissionHost

  /**
   * Construct the Sponsorship vertical.
   *
   * @param host - The client the pipeline runs against.
   */
  public constructor(host: SubmissionHost) {
    this.host = host
  }

  /**
   * Fund a budget for one sponsee, so its sponsored writes draw on it with no
   * signature from the sponsor. The fee budget leaves the sponsor's balance
   * now, and the sponsor holds the budget's own reserve.
   *
   * A budget, once it exists, always governs the pair: the sponsor's
   * co-signature no longer pays from its balance, only from the budget.
   * Ripple Custody never co-signs, so this is how a Ripple Custody account
   * sponsors, or is sponsored.
   *
   * The reserve allowance is spent as sponsored entries are created and does
   * not come back when they are deleted; add to it with {@link update}.
   *
   * @param params - The sponsee, and the fee budget and/or reserve allowance.
   * @param options - The sponsor (`from`, default: the primary), and the
   * usual write options.
   * @returns The result, naming the new budget.
   * @throws {@link IntentValidationError} if the budget is empty or invalid,
   * or the pair already has one (change it with {@link update}).
   */
  public async create(
    params: SponsorshipCreateParams,
    options?: SponsorshipWriteOptions,
  ): Promise<SponsorshipResult> {
    const sponsor = this.host.resolveAccount(options?.from)
    const tx = buildCreate(sponsor.address, params)
    if (
      (await readBudget(this.host, sponsor.address, params.sponsee)) !==
      undefined
    ) {
      throw new IntentValidationError(
        `${sponsor.address} already has a sponsorship budget for ` +
          `${params.sponsee}; change it with \`sponsorship.update\`.`,
      )
    }
    const result = await this.submitBudget(tx, sponsor, options)
    const created = await readBudget(this.host, sponsor.address, params.sponsee)
    return withIntent(result, { sponsorshipID: created?.index })
  }

  /**
   * Change a budget: top the fee budget up or take some back, change the
   * reserve allowance or the per-transaction cap, and set or clear the
   * signature requirements. Omitted fields are left as they are. Taking back
   * more than is left takes back what is left; the budget must still hold
   * something afterwards.
   *
   * @param params - The sponsee, and the changes.
   * @param options - The sponsor (`from`, default: the primary), and the
   * usual write options.
   * @returns The result, naming the budget.
   * @throws {@link IntentValidationError} if nothing changes, a change is
   * invalid, or the pair has no budget (fund one with {@link create}).
   */
  public async update(
    params: SponsorshipUpdateParams,
    options?: SponsorshipWriteOptions,
  ): Promise<SponsorshipResult> {
    const sponsor = this.host.resolveAccount(options?.from)
    const tx = buildUpdate(sponsor.address, params)
    const budget = await readBudget(this.host, sponsor.address, params.sponsee)
    if (budget === undefined) {
      throw new IntentValidationError(
        `${sponsor.address} has no sponsorship budget for ${params.sponsee}; ` +
          'fund one with `sponsorship.create`.',
      )
    }
    const result = await this.submitBudget(tx, sponsor, options)
    return withIntent(result, { sponsorshipID: budget.index })
  }

  /**
   * Delete a budget. Either side may; what is left of the fee budget, and the
   * budget's reserve, go back to the sponsor. Entries and accounts already
   * sponsored keep their sponsor: {@link end} ends those.
   *
   * Name the other side: `sponsee` when the calling account is the sponsor,
   * `sponsor` when it is the sponsee.
   *
   * @param params - The other side of the budget.
   * @param options - The calling account (`from`, default: the primary), and
   * the usual write options.
   * @returns The result, naming the deleted budget.
   * @throws {@link IntentValidationError} if not exactly one side is named,
   * or there is no such budget.
   */
  public async delete(
    params: SponsorshipDeleteParams,
    options?: SponsorshipWriteOptions,
  ): Promise<SponsorshipResult> {
    const account = this.host.resolveAccount(options?.from)
    if ((params.sponsee === undefined) === (params.sponsor === undefined)) {
      throw new IntentValidationError(
        '`sponsorship.delete` takes the other side of the budget: `sponsee` ' +
          'when the calling account is the sponsor, `sponsor` when it is the ' +
          'sponsee.',
      )
    }
    const sponsor = params.sponsor ?? account.address
    const sponsee = params.sponsee ?? account.address
    const budget = await readBudget(this.host, sponsor, sponsee)
    if (budget === undefined) {
      throw new IntentValidationError(
        `There is no sponsorship budget from ${sponsor} to ${sponsee}.`,
      )
    }
    const tx: SponsorshipSet = {
      TransactionType: 'SponsorshipSet',
      Account: account.address,
      Flags: SponsorshipSetFlags.tfDeleteObject,
      ...(params.sponsee === undefined
        ? { CounterpartySponsor: sponsor }
        : { Sponsee: sponsee }),
    }
    const result = await this.submitBudget(tx, account, options)
    return withIntent(result, { sponsorshipID: budget.index })
  }

  /**
   * Move the reserve of a ledger entry the calling account owns, or of the
   * account itself, onto a sponsor: whether it was unsponsored or held by
   * another sponsor. Only the owner can.
   *
   * The new sponsor authorizes it like any sponsored write: from a budget it
   * funded for the calling account, else by co-signing. Moving an account's
   * own base reserve always needs the co-signature, so the sponsor must then
   * be on a local or external signer of this client.
   *
   * On Ripple Custody this signs raw (it has no operation for it), so the
   * account needs raw signing enabled.
   *
   * @param params - The new sponsor, and the entry (omit for the account).
   * @param options - The owner (`from`, default: the primary), and the usual
   * write options.
   * @returns The result, naming what moved and to whom.
   * @throws {@link IntentValidationError} if the entry does not exist, or
   * the sponsor already holds it.
   * @throws {@link SignerCapabilityError} if the sponsor must co-sign and
   * cannot.
   */
  public async transfer(
    params: SponsorshipTransferParams,
    options?: SponsorshipTransferOptions,
  ): Promise<SubmissionResult<SponsorshipTransferIntent>> {
    const account = this.host.resolveAccount(options?.from)
    const current = await this.currentSponsor(account.address, params.objectID)
    if (current === params.sponsor) {
      throw new IntentValidationError(
        `${params.sponsor} already holds this reserve.`,
      )
    }
    const tx: SponsorshipTransfer = {
      TransactionType: 'SponsorshipTransfer',
      Account: account.address,
      Flags:
        current === undefined
          ? SponsorshipTransferFlags.tfSponsorshipCreate
          : SponsorshipTransferFlags.tfSponsorshipReassign,
    }
    if (params.objectID !== undefined) {
      tx.ObjectID = params.objectID
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
      sponsor: {
        account: params.sponsor,
        fee: false,
        reserve: true,
        alwaysCosign: params.objectID === undefined,
      },
    })
    return withIntent(result, {
      objectID: params.objectID,
      sponsor: params.sponsor,
    })
  }

  /**
   * End the reserve sponsorship of a ledger entry or an account; the owner
   * carries the reserve again. Either side may: the sponsee alone, or the
   * sponsor naming `sponsee`. A sponsor cannot move it to another sponsor
   * (the sponsee does, with {@link transfer}).
   *
   * The owner must be able to carry the reserve once the sponsorship ends,
   * or the ledger refuses; this is checked first, and the error says how much
   * XRP the owner is short.
   *
   * Ending does not touch a budget between the two: {@link delete} does.
   *
   * @param params - The entry (omit for the account), and the sponsee when
   * the calling account is the sponsor.
   * @param options - The calling account (`from`, default: the primary), and
   * the usual write options.
   * @returns The result, naming what ended and whose it is again.
   * @throws {@link IntentValidationError} if it is not sponsored (by the
   * calling account, when it names `sponsee`), or the owner cannot carry the
   * reserve.
   */
  public async end(
    params: SponsorshipEndParams = {},
    options: SponsorshipTransferOptions = {},
  ): Promise<SubmissionResult<SponsorshipEndIntent>> {
    const account = this.host.resolveAccount(options.from)
    const sponsee = params.sponsee ?? account.address
    await this.assertEndable(account.address, params)
    await this.assertCanCarry(sponsee, params.objectID === undefined)
    const tx: SponsorshipTransfer = {
      TransactionType: 'SponsorshipTransfer',
      Account: account.address,
      Flags: SponsorshipTransferFlags.tfSponsorshipEnd,
      ...(params.objectID === undefined ? {} : { ObjectID: params.objectID }),
      ...(params.sponsee === undefined ? {} : { Sponsee: params.sponsee }),
    }
    const result = await submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options.fee,
      dryRun: options.dryRun,
      idempotencyKey: options.idempotencyKey,
    })
    return withIntent(result, { objectID: params.objectID, sponsee })
  }

  /**
   * Read the budget between a sponsor and a sponsee. No signer required.
   *
   * @param params - The sponsee, and the sponsor (default: the primary).
   * @returns The budget, or `undefined` data when there is none.
   */
  public async retrieve(
    params: SponsorshipRetrieveParams,
  ): Promise<SponsorshipRetrieveResult> {
    return retrieveSponsorship(this.host, params)
  }

  /**
   * List the budgets an account is on one side of. No signer required.
   *
   * @param params - The account (default: the primary), and the side
   * (default: `'sponsor'`).
   * @returns The budgets and their ledger indexes.
   */
  public async list(
    params?: SponsorshipListParams,
  ): Promise<SponsorshipListResult> {
    return listSponsorships(this.host, params)
  }

  /**
   * Submit a budget write.
   *
   * @param tx - The `SponsorshipSet`.
   * @param account - The account making it.
   * @param options - The caller's options.
   * @returns The submission result.
   */
  private async submitBudget(
    tx: SponsorshipSet,
    account: Account,
    options: SponsorshipWriteOptions | undefined,
  ): Promise<SubmissionResult> {
    return submitTransaction(this.host, {
      transaction: tx,
      account,
      fee: options?.fee,
      dryRun: options?.dryRun,
      idempotencyKey: options?.idempotencyKey,
      sponsor: options?.sponsor,
    })
  }

  /**
   * Refuse to end a sponsorship that is not there: the target is not
   * sponsored, or (when the caller names `sponsee`) not by the caller.
   *
   * @param caller - The account ending it.
   * @param params - The entry and the sponsee.
   * @throws {@link IntentValidationError} if it cannot be ended.
   */
  private async assertEndable(
    caller: string,
    params: SponsorshipEndParams,
  ): Promise<void> {
    const sponsee = params.sponsee ?? caller
    const current = await this.currentSponsor(sponsee, params.objectID)
    const asSponsor = params.sponsee !== undefined
    if (current === undefined || (asSponsor && current !== caller)) {
      const by = asSponsor ? ` by ${caller}` : ''
      throw new IntentValidationError(
        `${params.objectID ?? sponsee} is not sponsored${by}.`,
      )
    }
  }

  /**
   * Who holds the reserve of an account, or of one of the entries it owns.
   *
   * @param owner - The account.
   * @param objectID - The entry, or `undefined` for the account itself.
   * @returns The sponsor, or `undefined` when the owner holds it.
   * @throws {@link IntentValidationError} if the entry or account does not
   * exist.
   */
  private async currentSponsor(
    owner: string,
    objectID: string | undefined,
  ): Promise<string | undefined> {
    const entry = await ledgerEntryNode<Record<string, unknown>>(
      this.host,
      objectID === undefined ? { account_root: owner } : { index: objectID },
    )
    if (entry === undefined) {
      throw new IntentValidationError(
        `${objectID ?? owner} does not exist on the ledger.`,
      )
    }
    return sponsorOfOwnSide(entry, owner)
  }

  /**
   * Check that an account can carry a reserve it is given back: one base
   * reserve for the account itself, one owner reserve for an entry.
   *
   * @param owner - The account.
   * @param ofAccount - Whether it is the account's own base reserve.
   * @throws {@link IntentValidationError} if its balance falls short.
   */
  private async assertCanCarry(
    owner: string,
    ofAccount: boolean,
  ): Promise<void> {
    const { data } = await retrieveAccount(this.host, { account: owner })
    const info = await this.host.ledger.request<{
      result?: {
        info?: {
          validated_ledger?: {
            reserve_base_xrp?: number
            reserve_inc_xrp?: number
          }
        }
      }
    }>({ command: 'server_info' })
    const ledger = info.result?.info?.validated_ledger
    const added = ofAccount ? ledger?.reserve_base_xrp : ledger?.reserve_inc_xrp
    if (data.reserve === undefined || added === undefined) {
      return
    }
    const needed = new BigNumber(data.reserve.total).plus(added)
    if (new BigNumber(data.xrpBalance).isLessThan(needed)) {
      const short = dropsToXrpString(
        needed
          .minus(data.xrpBalance)
          .shiftedBy(XRP_DECIMALS)
          .integerValue(BigNumber.ROUND_CEIL)
          .toFixed(0),
      )
      throw new IntentValidationError(
        `${owner} holds ${data.xrpBalance} XRP but would need ${needed.toString()} ` +
          `XRP to carry this reserve itself; send it ${short} XRP first.`,
      )
    }
  }
}

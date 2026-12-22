import type { LedgerEntry, Transaction } from 'xrpl'

import type { Account, ReadAccount } from '../domain/index.js'
import {
  AccountNotFoundError,
  IntentValidationError,
  SignerCapabilityError,
} from '../errors.js'
import type { SubmissionHost } from '../pipeline/host.js'
import { ledgerEntryNode } from '../reads/read-helpers.js'

import { reserveByDefault } from './reserve-default.js'
import {
  LSF_REQUIRE_SIGN_FOR_FEE,
  LSF_REQUIRE_SIGN_FOR_RESERVE,
  RESERVE_SPONSORABLE,
  SPF_SPONSOR_FEE,
  SPF_SPONSOR_RESERVE,
} from './rules.js'
import type { SponsorOption } from './types.js'

/** No cap, or nothing left: a budget field's empty value. */
const NONE = 0n

/**
 * A sponsor option as the pipeline takes it: the caller's option, or one an
 * SDK operation builds itself (`Sponsorship.transfer`).
 */
export interface SponsorRequest extends SponsorOption {
  /**
   * The write moves an account's own base reserve: the protocol needs the
   * sponsor's signature whatever budget exists, and draws on no budget's
   * reserve allowance.
   */
  readonly alwaysCosign?: boolean
}

/** How a sponsored write is authorized, worked out before it is signed. */
export interface ResolvedSponsor {
  /** The transaction, carrying `Sponsor` and `SponsorFlags`. */
  readonly transaction: Transaction
  /** The sponsor's address. */
  readonly sponsor: string
  /** The sponsor's account, when it must co-sign; absent on a budget. */
  readonly cosigner?: Account
  /**
   * The budget the write draws on, when there is one. It governs even when the
   * sponsor co-signs.
   */
  readonly budget?: LedgerEntry.Sponsorship
}

/** What a sponsored write asks of its sponsor. */
export interface SponsorNeeds {
  /** The sponsor's address. */
  readonly sponsor: string
  /** Whether the sponsor pays the fee. */
  readonly fee: boolean
  /** Whether the sponsor holds the reserve. */
  readonly reserve: boolean
}

/**
 * Resolve the sponsor's address.
 *
 * @param host - The client.
 * @param account - The address, or one of the client's Custody account ids.
 * @returns The address.
 */
export function sponsorAddress(
  host: SubmissionHost,
  account: ReadAccount,
): string {
  return typeof account === 'string'
    ? account
    : host.resolveAccount(account).address
}

/**
 * The sponsor option for one step of a multi-step operation: none for a step
 * the sponsor itself submits, since an account cannot sponsor its own write.
 *
 * @param host - The client.
 * @param account - The account submitting the step.
 * @param option - The caller's sponsor option.
 * @returns The option, or `undefined` for the sponsor's own step.
 */
export function sponsorForStep(
  host: SubmissionHost,
  account: Account,
  option: SponsorOption | undefined,
): SponsorOption | undefined {
  if (option === undefined) {
    return undefined
  }
  return sponsorAddress(host, option.account) === account.address
    ? undefined
    : option
}

/**
 * Read the budget a sponsor has funded for a sponsee.
 *
 * @param host - The client.
 * @param sponsor - The sponsor's address.
 * @param sponsee - The sponsee's address.
 * @returns The `Sponsorship` entry, or `undefined` when there is none.
 */
export async function readBudget(
  host: SubmissionHost,
  sponsor: string,
  sponsee: string,
): Promise<LedgerEntry.Sponsorship | undefined> {
  return ledgerEntryNode<LedgerEntry.Sponsorship>(host, {
    sponsorship: { sponsor, sponsee },
  })
}

/**
 * Work out the sponsor fields of a write and how the sponsor authorizes it:
 * from a budget it funded, or by co-signing.
 *
 * A budget, once it exists, always governs, with no fallback to the sponsor's
 * balance, so a budget that cannot cover the write is refused here instead
 * of failing on the ledger. With no budget, or one that requires the
 * sponsor's signature, the sponsor must co-sign: it has to be one of this
 * client's accounts, on a signer that can co-sign.
 *
 * @param host - The client.
 * @param account - The account making the write (the sponsee).
 * @param request - The write as the vertical built it, and the sponsor option.
 * @param request.transaction - The write.
 * @param request.sponsor - The sponsor option.
 * @returns The sponsored transaction and how it is authorized.
 * @throws {@link IntentValidationError} if the option is invalid, or the
 * budget cannot cover the write.
 * @throws {@link SignerCapabilityError} if the sponsor must co-sign and
 * cannot.
 */
export async function resolveSponsor(
  host: SubmissionHost,
  account: Account,
  request: { transaction: Transaction; sponsor: SponsorRequest },
): Promise<ResolvedSponsor> {
  const { transaction } = request
  const reserve =
    request.sponsor.reserve ??
    (await reserveByDefault(host, account.address, transaction))
  const needs = readNeeds(host, account, {
    transaction,
    sponsor: { ...request.sponsor, reserve },
  })
  const sponsored: Transaction = {
    ...transaction,
    Sponsor: needs.sponsor,
    SponsorFlags: sponsorFlags(needs),
  }
  const always = request.sponsor.alwaysCosign ?? false
  const budget = await readBudget(host, needs.sponsor, account.address)
  if (budget !== undefined) {
    assertBudgetCovers(
      budget,
      // An account's own base reserve is not counted against the allowance.
      { ...needs, reserve: needs.reserve && !always },
      transaction.TransactionType,
    )
  }
  if (!needsCosign(budget, needs, always)) {
    return { transaction: sponsored, sponsor: needs.sponsor, budget }
  }
  return {
    transaction: sponsored,
    sponsor: needs.sponsor,
    budget,
    cosigner: cosignerFor(host, needs.sponsor, {
      sponsee: account,
      hasBudget: budget !== undefined,
    }),
  }
}

/**
 * Read and check what a sponsor option asks for, filling its defaults.
 *
 * @param host - The client.
 * @param account - The account making the write.
 * @param request - The write and the sponsor option.
 * @param request.transaction - The write.
 * @param request.sponsor - The sponsor option.
 * @returns The sponsor and what it pays for.
 * @throws {@link IntentValidationError} if the option is invalid.
 */
export function readNeeds(
  host: SubmissionHost,
  account: Account,
  request: { transaction: Transaction; sponsor: SponsorOption },
): SponsorNeeds {
  const { transaction, sponsor: option } = request
  const type = transaction.TransactionType
  const sponsor = sponsorAddress(host, option.account)
  if (sponsor === account.address) {
    throw new IntentValidationError(
      `${account.address} cannot sponsor its own ${type}.`,
    )
  }
  const fee = option.fee ?? true
  const reserve = option.reserve ?? false
  if (reserve && !RESERVE_SPONSORABLE.has(type)) {
    throw new IntentValidationError(
      `The reserve of a ${type} cannot be sponsored; pass \`reserve: false\` ` +
        'to sponsor its fee only.',
    )
  }
  if (!fee && !reserve) {
    throw new IntentValidationError(
      'A sponsor option must sponsor the fee, the reserve, or both.',
    )
  }
  return { sponsor, fee, reserve }
}

/**
 * The `SponsorFlags` value for what the sponsor pays.
 *
 * @param needs - What the sponsor pays.
 * @returns The flags.
 */
export function sponsorFlags(needs: SponsorNeeds): number {
  const fee = needs.fee ? SPF_SPONSOR_FEE : 0
  const reserve = needs.reserve ? SPF_SPONSOR_RESERVE : 0
  return fee + reserve
}

/**
 * Whether the sponsor must co-sign: there is no budget, the budget requires
 * the signature for what the write draws on, or the protocol always does.
 *
 * @param budget - The budget, if any.
 * @param needs - What the write draws on.
 * @param always - Whether the protocol always needs the signature.
 * @returns `true` when the sponsor must co-sign.
 */
export function needsCosign(
  budget: LedgerEntry.Sponsorship | undefined,
  needs: SponsorNeeds,
  always: boolean,
): boolean {
  if (always || budget === undefined) {
    return true
  }
  return (
    (needs.fee && hasLedgerFlag(budget, LSF_REQUIRE_SIGN_FOR_FEE)) ||
    (needs.reserve && hasLedgerFlag(budget, LSF_REQUIRE_SIGN_FOR_RESERVE))
  )
}

/**
 * Check that a budget holds what the write will draw on.
 *
 * @param budget - The `Sponsorship` entry.
 * @param needs - What the write sponsors.
 * @param type - The transactor, for the error.
 * @throws {@link IntentValidationError} if the budget lacks either.
 */
export function assertBudgetCovers(
  budget: LedgerEntry.Sponsorship,
  needs: SponsorNeeds,
  type: string,
): void {
  const pair = `${budget.Owner} → ${budget.Sponsee}`
  const without = goWithout(type)
  if (needs.fee && BigInt(budget.FeeAmount ?? '0') === NONE) {
    throw new IntentValidationError(
      `The sponsorship budget ${pair} has no fee budget left, and an ` +
        'existing budget always pays the fee. Top it up with ' +
        `\`sponsorship.update({ feeBudgetDelta })\`${without.fee}.`,
    )
  }
  if (needs.reserve && (budget.RemainingOwnerCount ?? 0) === 0) {
    throw new IntentValidationError(
      `The sponsorship budget ${pair} has no reserve allowance left, and an ` +
        'existing budget always holds the reserve. Add to it with ' +
        `\`sponsorship.update({ reserveCountDelta })\`${without.reserve}.`,
    )
  }
}

/**
 * How a caller goes without each kind of sponsorship, for the errors. A
 * `SponsorshipTransfer` exists to move a reserve, so it has no way to go
 * without that one.
 *
 * @param type - The transactor.
 * @returns The advice to end each error with, possibly empty.
 */
function goWithout(type: string): { fee: string; reserve: string } {
  if (type === 'SponsorshipTransfer') {
    return { fee: ', or leave `sponsorPaysFee` unset', reserve: '' }
  }
  return {
    fee: ', or pass `fee: false`',
    reserve:
      `, or pass \`reserve: false\` for the account to hold this ${type}'s ` +
      'reserve itself',
  }
}

/**
 * Check that a fee fits the budget's fee left and per-transaction cap.
 *
 * @param budget - The `Sponsorship` entry.
 * @param feeDrops - The transaction's fee, in drops.
 * @throws {@link IntentValidationError} if it does not.
 */
export function assertBudgetFee(
  budget: LedgerEntry.Sponsorship,
  feeDrops: string,
): void {
  const fee = BigInt(feeDrops)
  const cap = BigInt(budget.MaxFee ?? '0')
  if (cap > NONE && fee > cap) {
    throw new IntentValidationError(
      `The fee of ${feeDrops} drops is above the sponsorship budget's ` +
        `per-transaction cap of ${cap} drops.`,
    )
  }
  const left = BigInt(budget.FeeAmount ?? '0')
  if (fee > left) {
    throw new IntentValidationError(
      `The fee of ${feeDrops} drops is more than the ${left} drops left in ` +
        'the sponsorship budget.',
    )
  }
}

/**
 * The sponsor's account, for a co-signature.
 *
 * @param host - The client.
 * @param sponsor - The sponsor's address.
 * @param context - The account making the write, and whether a budget exists
 * (and so requires the signature).
 * @param context.sponsee - The account making the write.
 * @param context.hasBudget - Whether a budget exists.
 * @returns The sponsor's account.
 * @throws {@link SignerCapabilityError} if this client cannot co-sign as the
 * sponsor, or the sponsee's signer cannot take a co-signature.
 */
export function cosignerFor(
  host: SubmissionHost,
  sponsor: string,
  context: { sponsee: Account; hasBudget: boolean },
): Account {
  const { sponsee } = context
  const why = context.hasBudget
    ? `The sponsorship budget ${sponsor} → ${sponsee.address} requires the sponsor's signature`
    : `${sponsor} has no sponsorship budget for ${sponsee.address}, so it must co-sign`
  const fix =
    'Have the sponsor fund a budget with `sponsorship.create`, or hold ' +
    'both accounts on local or external signers.'
  if (sponsee.signer.kind !== 'local' && sponsee.signer.kind !== 'external') {
    throw new SignerCapabilityError(
      `${why}, but ${sponsee.signer.kind} builds and signs ` +
        `${sponsee.address}'s transactions itself and takes no co-signature. ${fix}`,
    )
  }
  const account = registeredAccount(host, sponsor, `${why}. ${fix}`)
  if (account.signer.signAsSponsor === undefined) {
    throw new SignerCapabilityError(
      `${why}, and its ${account.signer.kind} signer cannot co-sign as a ` +
        `sponsor. ${fix}`,
    )
  }
  return account
}

/**
 * One of this client's accounts, by address.
 *
 * @param host - The client.
 * @param address - The address.
 * @param why - What the account is needed for, for the error.
 * @returns The account.
 * @throws {@link SignerCapabilityError} if the client does not hold it.
 */
export function registeredAccount(
  host: SubmissionHost,
  address: string,
  why: string,
): Account {
  try {
    return host.resolveAccount(address)
  } catch (error) {
    if (error instanceof AccountNotFoundError) {
      throw new SignerCapabilityError(
        `${address} is not one of this client's accounts. ${why}`,
        { cause: error },
      )
    }
    throw error
  }
}

/**
 * Whether a ledger flag is set on a budget.
 *
 * @param budget - The `Sponsorship` entry.
 * @param flag - The flag bit.
 * @returns `true` when set.
 */
function hasLedgerFlag(budget: LedgerEntry.Sponsorship, flag: number): boolean {
  // eslint-disable-next-line no-bitwise -- Ledger flags are a bitmask.
  return (budget.Flags & flag) !== 0
}

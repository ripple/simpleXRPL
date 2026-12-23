import BigNumber from 'bignumber.js'
import type { Payment } from 'xrpl'

import { toDrops } from '../amount/amount.js'
import type { Account, SubmissionResult } from '../domain/index.js'
import {
  AccountNotFoundError,
  IntentValidationError,
  SimpleXRPLError,
} from '../errors.js'
import { continueMultiStep } from '../orchestration/index.js'
import type { SubmissionHost } from '../pipeline/index.js'
import { submitTransaction, withIntent } from '../pipeline/index.js'
import { ledgerEntryNode } from '../reads/read-helpers.js'
import {
  cosignerFor,
  needsCosign,
  readBudget,
  sponsorAddress,
  sponsorForStep,
} from '../sponsorship/resolve.js'
import { TF_SPONSOR_CREATED_ACCOUNT } from '../sponsorship/rules.js'

import type {
  AccountActivateOptions,
  AccountActivateParams,
  AccountWriteOptions,
} from './account.types.js'

/** XRP added on top of the base reserve by `activate` so the new account can
 * afford its own `defaultRipple` transaction. */
const ACTIVATION_BUFFER_XRP = 1

/** What a sponsored `activate` sends by default: 1 drop, the least it may. */
const SPONSORED_ACTIVATION_XRP = '0.000001'

/** Inputs for {@link activateAccount}. */
export interface ActivateRequest {
  /** The caller's parameters. */
  readonly params: AccountActivateParams
  /** The caller's options. */
  readonly options?: AccountActivateOptions
  /** Enable rippling on the new account, with the given options. */
  readonly setDefaultRipple: (
    options: AccountWriteOptions,
  ) => Promise<SubmissionResult<undefined>>
}

/**
 * Activate a created account from the operator (primary) account: pay it,
 * then enable rippling on it. See `AccountVertical.activate`.
 *
 * @param host - The client.
 * @param request - The parameters, options, and the settings step.
 * @returns The settings change's result (the payment's when it is skipped),
 * carrying the payment's quarantine release intent ids.
 * @throws {@link IntentValidationError} if a sponsored activation cannot work.
 */
export async function activateAccount(
  host: SubmissionHost,
  request: ActivateRequest,
): Promise<SubmissionResult<undefined>> {
  const { params } = request
  const options = request.options ?? {}
  const operator = host.resolveAccount()
  const sponsored = params.sponsored ?? false
  if (sponsored) {
    await assertSponsorable(host, params, options)
  } else {
    await assertSettingsStepSponsorable(host, params, options)
  }
  const funded = await submitTransaction(host, {
    transaction: await activationPayment(host, operator.address, params),
    account: operator,
    fee: options.fee,
    sponsor: sponsorForStep(host, operator, options.sponsor),
    dryRun: options.dryRun,
    idempotencyKey: options.idempotencyKey,
    autoReleaseQuarantine: options.autoReleaseQuarantine,
  })
  if (!wantsDefaultRipple(params)) {
    return withIntent(funded, undefined)
  }
  // The payment has landed: a failure from here on reports it.
  const result = await continueMultiStep([funded], async () =>
    request.setDefaultRipple({
      from: params.destination,
      fee: options.fee,
      // A sponsored account holds no XRP to pay a fee with.
      sponsor: sponsored
        ? { account: operator.address, fee: true, reserve: false }
        : options.sponsor,
      dryRun: options.dryRun,
    }),
  )
  // The settings change is the result, but the release intents belong to the
  // funding payment: hand them back so the caller can track them.
  return {
    ...result,
    quarantineReleaseIntentIds: funded.quarantineReleaseIntentIds,
  }
}

/**
 * Build the payment that creates the account.
 *
 * @param host - The client.
 * @param operator - The operator's address.
 * @param params - The destination, amount, and whether it is sponsored.
 * @returns The payment.
 */
async function activationPayment(
  host: SubmissionHost,
  operator: string,
  params: AccountActivateParams,
): Promise<Payment> {
  const amount = params.amount ?? (await defaultAmount(host, params))
  const payment: Payment = {
    TransactionType: 'Payment',
    Account: operator,
    Destination: params.destination,
    Amount: toDrops(amount),
  }
  if (params.sponsored ?? false) {
    payment.Flags = TF_SPONSOR_CREATED_ACCOUNT
  }
  return payment
}

/**
 * The XRP an activation sends by default: 1 drop to a sponsored account,
 * else the base reserve plus a buffer so the new account can afford the
 * follow-up `defaultRipple` fee without dropping below it.
 *
 * Added in decimal, not floating point: `reserve_base_xrp` is a JSON number,
 * and a fractional reserve makes IEEE754 addition produce artifacts that
 * toDrops rejects outright (a 1.03 reserve yields '2.0300000000000002',
 * which throws "too many decimal places" and breaks every activation).
 *
 * @param host - The client.
 * @param params - Whether the account is sponsored.
 * @returns The amount, in XRP.
 */
async function defaultAmount(
  host: SubmissionHost,
  params: AccountActivateParams,
): Promise<string> {
  if (params.sponsored ?? false) {
    return SPONSORED_ACTIVATION_XRP
  }
  return new BigNumber(await baseReserveXrp(host))
    .plus(ACTIVATION_BUFFER_XRP)
    .toString()
}

/**
 * Whether the activation enables rippling on the new account: by default,
 * unless it is sponsored.
 *
 * @param params - The caller's parameters.
 * @returns `true` when it does.
 */
function wantsDefaultRipple(params: AccountActivateParams): boolean {
  return params.defaultRipple ?? !(params.sponsored ?? false)
}

/**
 * Refuse a sponsored activation that cannot work, before the account is
 * created: an account that already exists cannot be created on a sponsor's
 * reserve (it moves its reserve with `sponsorship.transfer` instead), the
 * operator is the sponsor, and enabling rippling on the new account needs the
 * operator's co-signature (the new account holds no XRP for the fee, and no
 * budget can exist for it yet).
 *
 * @param host - The client.
 * @param params - The caller's parameters.
 * @param options - The caller's options.
 * @throws {@link IntentValidationError} if the activation cannot work.
 * @throws {@link SignerCapabilityError} if the operator cannot co-sign the
 * new account's `defaultRipple` change.
 */
async function assertSponsorable(
  host: SubmissionHost,
  params: AccountActivateParams,
  options: AccountActivateOptions,
): Promise<void> {
  const { destination } = params
  if (options.sponsor !== undefined) {
    throw new IntentValidationError(
      'A sponsored activation is sponsored by the operator; drop the ' +
        '`sponsor` option.',
    )
  }
  const existing = await ledgerEntryNode(host, { account_root: destination })
  if (existing !== undefined) {
    throw new IntentValidationError(
      `${destination} already exists, so it cannot be created on the ` +
        "operator's reserve. Move its reserve with `sponsorship.transfer` " +
        'from that account instead.',
    )
  }
  if (wantsDefaultRipple(params)) {
    cosignerFor(host, host.resolveAccount().address, {
      sponsee: newAccount(host, destination),
      hasBudget: false,
    })
  }
}

/**
 * Refuse, before the payment, an activation whose `sponsor` option could not
 * pay for the new account's `defaultRipple` change. The payment draws on the
 * operator's sponsorship; the settings change is the new account's own write,
 * and a new account has no budget, so the sponsor has to co-sign it.
 *
 * @param host - The client.
 * @param params - The caller's parameters.
 * @param options - The caller's options.
 * @throws {@link IntentValidationError} if the new account is not one of this
 * client's accounts.
 * @throws {@link SignerCapabilityError} if the sponsor must co-sign the
 * settings change and cannot.
 */
async function assertSettingsStepSponsorable(
  host: SubmissionHost,
  params: AccountActivateParams,
  options: AccountActivateOptions,
): Promise<void> {
  if (options.sponsor === undefined || !wantsDefaultRipple(params)) {
    return
  }
  const sponsor = sponsorAddress(host, options.sponsor.account)
  const sponsee = newAccount(host, params.destination)
  // An account being funded again may already have a budget.
  const budget = await readBudget(host, sponsor, sponsee.address)
  if (needsCosign(budget, { sponsor, fee: true, reserve: false }, false)) {
    cosignerFor(host, sponsor, { sponsee, hasBudget: budget !== undefined })
  }
}

/**
 * The account a sponsored activation creates, when it must sign its own
 * `defaultRipple` change.
 *
 * @param host - The client.
 * @param destination - The new account's address.
 * @returns The account.
 * @throws {@link IntentValidationError} if this client does not hold it.
 */
function newAccount(host: SubmissionHost, destination: string): Account {
  try {
    return host.resolveAccount(destination)
  } catch (error) {
    if (error instanceof AccountNotFoundError) {
      throw new IntentValidationError(
        `Enabling rippling on ${destination} needs it to be one of this ` +
          "client's accounts; pass `defaultRipple: false`.",
        { cause: error },
      )
    }
    throw error
  }
}

/**
 * Fetch the network's base reserve (in XRP) from `server_info`.
 *
 * @param host - The client.
 * @returns The base reserve, in XRP.
 * @throws {@link SimpleXRPLError} if the base reserve is not reported.
 */
async function baseReserveXrp(host: SubmissionHost): Promise<number> {
  const info = await host.ledger.request<{
    result: { info: { validated_ledger?: { reserve_base_xrp?: number } } }
  }>({ command: 'server_info' })
  const reserve = info.result.info.validated_ledger?.reserve_base_xrp
  if (reserve === undefined) {
    throw new SimpleXRPLError(
      'Could not determine the base reserve from server_info',
    )
  }
  return reserve
}

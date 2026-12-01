import { Wallet } from 'xrpl'
import type { Payment } from 'xrpl'

import {
  IntentValidationError,
  LocalSigner,
  submitTransaction,
  submitTransactionAsync,
} from '../../../src/index.js'
import type {
  Account,
  SubmissionHost,
  SubmissionResult,
  SubmitRequest,
} from '../../../src/index.js'

import { fakeLedger } from './fake-ledger.js'

const PLACEHOLDER: SubmissionResult = {
  source: 'xrpld',
  intent: undefined,
  response: {} as never,
}

/**
 * A host in capture mode over a ledger that records anything submitted.
 *
 * @returns The host, what it captured, the ledger and an account.
 */
function capturingHost(): {
  host: SubmissionHost
  captured: SubmitRequest[]
  ledger: ReturnType<typeof fakeLedger>
  account: Account
} {
  const wallet = Wallet.generate()
  const signer = LocalSigner.fromSeed(wallet.seed as string)
  const account: Account = { address: wallet.classicAddress, signer }
  const ledger = fakeLedger()
  const captured: SubmitRequest[] = []
  const host: SubmissionHost = {
    ledger,
    resolveAccount: () => account,
    registerLocalAccount: () => account,
    primaryAddress: () => account.address,
    capture(request) {
      captured.push(request)
      return PLACEHOLDER
    },
  }
  return { host, captured, ledger, account }
}

describe('the pipeline in capture mode', () => {
  it('hands the built submission to the host and submits nothing', async () => {
    const { host, captured, ledger, account } = capturingHost()
    const transaction: Payment = {
      TransactionType: 'Payment',
      Account: account.address,
      Destination: Wallet.generate().classicAddress,
      Amount: '1000',
    }
    const request: SubmitRequest = { transaction, account }

    const result = await submitTransaction(host, request)

    expect(result).toBe(PLACEHOLDER)
    expect(captured).toEqual([request])
    // Not autofilled, not signed, not submitted.
    expect(captured[0].transaction.Sequence).toBeUndefined()
    expect(ledger.submitted).toHaveLength(0)
  })

  it('still validates the transaction before capturing it', async () => {
    const { host, captured, account } = capturingHost()
    await expect(
      submitTransaction(host, {
        transaction: {
          TransactionType: 'Payment',
          Account: account.address,
          Destination: 'not-an-address',
          Amount: '1000',
        },
        account,
      }),
    ).rejects.toBeInstanceOf(IntentValidationError)
    expect(captured).toHaveLength(0)
  })

  it('refuses an asynchronous submission', async () => {
    const { host, captured, account } = capturingHost()
    await expect(
      submitTransactionAsync(host, {
        transaction: {
          TransactionType: 'AccountSet',
          Account: account.address,
        },
        account,
      }),
    ).rejects.toThrow(/asynchronous submission cannot be captured/u)
    expect(captured).toHaveLength(0)
  })
})

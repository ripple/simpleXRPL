import { GlobalFlags, Wallet } from 'xrpl'
import type { Transaction } from 'xrpl'

import {
  buildBatch,
  requiredBatchSigners,
  toInnerTransaction,
} from '../../../src/batch/assemble.js'
import { IntentValidationError, XRP } from '../../../src/index.js'

import { batchClient } from './batch-fixture.js'

const HIGH_BIT_FLAG = 0x80000000
const DEST = Wallet.generate().classicAddress

describe('toInnerTransaction', () => {
  it('adds the inner-batch flag without touching the transaction it was given', () => {
    const payment: Transaction = {
      TransactionType: 'Payment',
      Account: 'rA',
      Destination: 'rB',
      Amount: '1',
    }
    const inner = toInnerTransaction(payment)
    expect(inner.Flags).toBe(GlobalFlags.tfInnerBatchTxn)
    expect(payment.Flags).toBeUndefined()
  })

  it('keeps flags given by name, and stays unsigned with the top bit set', () => {
    const named = toInnerTransaction({
      TransactionType: 'Payment',
      Account: 'rA',
      Destination: 'rB',
      Amount: '1',
      Flags: { tfPartialPayment: true },
    })
    expect(named.Flags).toBe(GlobalFlags.tfInnerBatchTxn + 0x00020000)

    const topBit = toInnerTransaction({
      TransactionType: 'AccountSet',
      Account: 'rA',
      Flags: HIGH_BIT_FLAG,
    })
    expect(topBit.Flags).toBe(HIGH_BIT_FLAG + GlobalFlags.tfInnerBatchTxn)
  })

  it('refuses a nested Batch', () => {
    expect(() =>
      toInnerTransaction(buildBatch('allOrNothing', 'rA', [])),
    ).toThrow(
      new IntentValidationError('A Batch cannot contain another Batch.'),
    )
  })

  it('refuses a ledger-generated pseudo-transaction', () => {
    expect(() =>
      toInnerTransaction({
        TransactionType: 'SetFee',
        Account: 'rA',
      } as unknown as Transaction),
    ).toThrow(/cannot contain a SetFee transaction/u)
  })
})

describe('requiredBatchSigners', () => {
  const inner = (fields: Record<string, unknown>): never =>
    ({ TransactionType: 'AccountSet', ...fields }) as never

  it('lists every other inner account once, in first-appearance order', () => {
    expect(
      requiredBatchSigners('rOuter', [
        inner({ Account: 'rOuter' }),
        inner({ Account: 'rB' }),
        inner({ Account: 'rA' }),
        inner({ Account: 'rB' }),
      ]),
    ).toEqual(['rB', 'rA'])
  })

  it("needs none when every operation is the submitter's own", () => {
    expect(
      requiredBatchSigners('rOuter', [
        inner({ Account: 'rOuter' }),
        inner({ Account: 'rOuter' }),
      ]),
    ).toEqual([])
  })

  it('asks the delegate, not the account holder, to sign a delegated transaction', () => {
    expect(
      requiredBatchSigners('rOuter', [
        inner({ Account: 'rHolder', Delegate: 'rDelegate' }),
        // Delegated to the submitter itself: the outer signature covers it.
        inner({ Account: 'rHolder2', Delegate: 'rOuter' }),
      ]),
    ).toEqual(['rDelegate'])
  })

  it('also asks a counterparty to sign', () => {
    expect(
      requiredBatchSigners('rOuter', [
        inner({ Account: 'rOuter', Counterparty: 'rCounter' }),
        inner({ Account: 'rOuter', Counterparty: 42 }),
      ]),
    ).toEqual(['rCounter'])
  })
})

describe('a batched method that does not build exactly one transaction', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('is rejected when it builds two', async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-bound with `apply` below
    const transfer = XRP.prototype.transfer
    jest
      .spyOn(XRP.prototype, 'transfer')
      .mockImplementation(async function twice(this: XRP, ...args) {
        await transfer.apply(this, args)
        return transfer.apply(this, args)
      })
    const { client, ledger } = await batchClient()
    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: DEST, amount: '1' }),
        op.account.set({ requireDest: true }),
      ]),
    ).rejects.toThrow(
      new IntentValidationError(
        'xrp.transfer built 2 transactions; a batched operation must build exactly one.',
      ),
    )
    expect(ledger.submitted).toHaveLength(0)
  })

  it('is rejected when it builds none', async () => {
    jest
      .spyOn(XRP.prototype, 'transfer')
      .mockImplementation(async () => ({}) as never)
    const { client } = await batchClient()
    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: DEST, amount: '1' }),
        op.account.set({ requireDest: true }),
      ]),
    ).rejects.toThrow(/xrp.transfer built 0 transactions/u)
  })
})

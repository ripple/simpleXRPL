import { GlobalFlags, Wallet } from 'xrpl'

import { IntentValidationError, mpt } from '../../../src/index.js'
import type { BatchBuilder, BatchOperation } from '../../../src/index.js'

import { batchClient, sorted } from './batch-fixture.js'

const MPT_ID = '0000012FFD9EE5DA93AC614B4DB94D7E0FCE415CA51BED47'
const DOMAIN_ID = 'A'.repeat(64)
const other = Wallet.generate().classicAddress
const units = { asset: mpt(MPT_ID, 2), value: '10.5' }
const usdPrice = { ticker: 'USD', issuer: other, amount: '90' }
const xrpPrice = { currency: 'XRP', amount: '5' } as const

/**
 * Every batchable method, with arguments that build a valid transaction and
 * the transaction type it must queue. Adding a method to the builder without
 * adding it here fails the "exposes exactly" test below.
 */
/** Queues one operation on a builder. */
interface Make {
  (op: BatchBuilder): BatchOperation
}

/**
 * One table entry: how to queue the operation, and the type it must build.
 *
 * @param make - Queues the operation.
 * @param type - The expected transaction type.
 * @returns The entry.
 */
function queues(make: Make, type: string): [Make, string] {
  return [make, type]
}

const METHODS: Record<string, Record<string, [Make, string]>> = {
  xrp: {
    transfer: queues(
      (op) => op.xrp.transfer({ to: other, amount: '1' }),
      'Payment',
    ),
    buyOffer: queues(
      (op) =>
        op.xrp.buyOffer({ amount: '50', orderType: 'limit', price: usdPrice }),
      'OfferCreate',
    ),
    sellOffer: queues(
      (op) =>
        op.xrp.sellOffer({ amount: '50', orderType: 'limit', price: usdPrice }),
      'OfferCreate',
    ),
    cancelOffer: queues(
      (op) => op.xrp.cancelOffer({ offerSequence: 7 }),
      'OfferCancel',
    ),
  },
  iou: {
    authorize: queues(
      (op) => op.iou.authorize({ ticker: 'USD', holder: other }),
      'TrustSet',
    ),
    clawback: queues(
      (op) => op.iou.clawback({ ticker: 'USD', holder: other, amount: '25' }),
      'Clawback',
    ),
    transfer: queues(
      (op) => op.iou.transfer({ ticker: 'USD', to: other, amount: '1' }),
      'Payment',
    ),
    buyOffer: queues(
      (op) =>
        op.iou.buyOffer({
          ticker: 'USD',
          amount: '10',
          orderType: 'limit',
          price: xrpPrice,
        }),
      'OfferCreate',
    ),
    sellOffer: queues(
      (op) =>
        op.iou.sellOffer({
          ticker: 'USD',
          amount: '10',
          orderType: 'limit',
          price: xrpPrice,
        }),
      'OfferCreate',
    ),
    cancelOffer: queues(
      (op) => op.iou.cancelOffer({ offerSequence: 7 }),
      'OfferCancel',
    ),
  },
  token: {
    authorize: queues(
      (op) => op.token.authorize({ mptIssuanceId: MPT_ID }),
      'MPTokenAuthorize',
    ),
    unauthorize: queues(
      (op) => op.token.unauthorize({ mptIssuanceId: MPT_ID }),
      'MPTokenAuthorize',
    ),
    grantHolder: queues(
      (op) => op.token.grantHolder({ mptIssuanceId: MPT_ID, holder: other }),
      'MPTokenAuthorize',
    ),
    revokeHolder: queues(
      (op) => op.token.revokeHolder({ mptIssuanceId: MPT_ID, holder: other }),
      'MPTokenAuthorize',
    ),
    lock: queues(
      (op) => op.token.lock({ mptIssuanceId: MPT_ID }),
      'MPTokenIssuanceSet',
    ),
    unlock: queues(
      (op) => op.token.unlock({ mptIssuanceId: MPT_ID }),
      'MPTokenIssuanceSet',
    ),
    destroy: queues(
      (op) => op.token.destroy({ mptIssuanceId: MPT_ID }),
      'MPTokenIssuanceDestroy',
    ),
    transfer: queues(
      (op) => op.token.transfer({ to: other, amount: units }),
      'Payment',
    ),
    clawback: queues(
      (op) => op.token.clawback({ holder: other, amount: units }),
      'Clawback',
    ),
  },
  credential: {
    issue: queues(
      (op) => op.credential.issue({ destination: other, credType: 'KYC' }),
      'CredentialCreate',
    ),
    accept: queues(
      (op) => op.credential.accept({ issuer: other, credType: 'KYC' }),
      'CredentialAccept',
    ),
    delete: queues(
      (op) => op.credential.delete({ credType: 'KYC', holder: other }),
      'CredentialDelete',
    ),
  },
  domain: {
    setCredentials: queues(
      (op) =>
        op.domain.setCredentials({
          domain: DOMAIN_ID,
          credList: [{ issuer: other, credType: 'KYC' }],
        }),
      'PermissionedDomainSet',
    ),
    delete: queues(
      (op) => op.domain.delete({ domain: DOMAIN_ID }),
      'PermissionedDomainDelete',
    ),
  },
  account: {
    set: queues((op) => op.account.set({ requireDest: true }), 'AccountSet'),
    setRegularKey: queues(
      (op) => op.account.setRegularKey({ regularKey: other }),
      'SetRegularKey',
    ),
    depositPreauth: queues(
      (op) => op.account.depositPreauth({ authorize: other }),
      'DepositPreauth',
    ),
  },
}

/**
 * The confidential token methods are batchable too. They need confidential
 * keys and encrypted balances on the ledger, so what each one queues is
 * covered with that fixture, in `test/unit/confidential/batch.test.ts`.
 */
const CONFIDENTIAL_METHODS: Record<string, readonly string[]> = {
  token: [
    'enableConfidential',
    'convertToConfidential',
    'mergeInbox',
    'confidentialTransfer',
    'convertToPublic',
    'confidentialClawback',
  ],
}

const CASES = Object.entries(METHODS).flatMap(([vertical, methods]) =>
  Object.entries(methods).map(
    ([method, [make, type]]) => [`${vertical}.${method}`, make, type] as const,
  ),
)

/**
 * Capture the builder a `batch.submit` callback receives.
 *
 * @returns The builder.
 */
async function builderOf(): Promise<BatchBuilder> {
  const { client } = await batchClient()
  let builder: BatchBuilder | undefined
  await client.batch
    .submit('allOrNothing', (op) => {
      builder = op
      return []
    })
    .catch(() => undefined)
  return builder as BatchBuilder
}

describe('the Batch builder', () => {
  it('exposes exactly the batchable write methods of each vertical', async () => {
    const builder = await builderOf()
    expect(sorted(Object.keys(builder))).toEqual(sorted(Object.keys(METHODS)))
    for (const [vertical, methods] of Object.entries(METHODS)) {
      expect(
        sorted(Object.keys(builder[vertical as keyof BatchBuilder])),
      ).toEqual(
        sorted([
          ...Object.keys(methods),
          ...(CONFIDENTIAL_METHODS[vertical] ?? []),
        ]),
      )
    }
  })

  it('leaves out methods that build several transactions or return a ledger id', async () => {
    const builder = await builderOf()
    // Reached as plain objects: these are absent from the builder's type too.
    const views = builder as unknown as Record<string, Record<string, unknown>>
    expect(views.iou.issue).toBeUndefined()
    expect(views.iou.lock).toBeUndefined()
    expect(views.iou.unlock).toBeUndefined()
    expect(views.token.issue).toBeUndefined()
    expect(views.domain.create).toBeUndefined()
    expect(views.account.create).toBeUndefined()
    expect(views.account.fund).toBeUndefined()
    expect(views.account.activate).toBeUndefined()
  })

  it.each(CASES)(
    '%s queues one inner transaction and submits nothing on its own',
    async (label, make, type) => {
      const { client, ledger, addresses } = await batchClient()
      let operation: BatchOperation | undefined
      await client.batch.submit('independent', (op) => {
        operation = make(op)
        // Nothing is signed or sent while the operations are being built.
        expect(ledger.submitted).toHaveLength(0)
        return [operation, op.xrp.transfer({ to: other, amount: '1' })]
      })

      expect(operation?.label).toBe(label)
      expect(ledger.submitted).toHaveLength(1)
      const [inner] = ledger
        .lastBatch()
        .RawTransactions.map((raw) => raw.RawTransaction)
      expect(inner.TransactionType).toBe(type)
      expect(inner.Account).toBe(addresses[0])

      expect(Number(inner.Flags) & GlobalFlags.tfInnerBatchTxn).toBe(
        GlobalFlags.tfInnerBatchTxn,
      )
    },
  )

  it.each([
    ['fee', { fee: { priority: 'high' } }],
    ['dryRun', { dryRun: true }],
    ['idempotencyKey', { idempotencyKey: 'key-1' }],
    ['autoReleaseQuarantine', { autoReleaseQuarantine: true }],
  ] as const)(
    'rejects the per-submission option %s on an operation',
    async (option, options) => {
      const { client, ledger } = await batchClient()
      await expect(
        client.batch.submit('allOrNothing', (op) => [
          // The builder's types leave these options out; a plain-JavaScript
          // caller can still pass them, so they are rejected at run time too.
          op.xrp.transfer({ to: other, amount: '1' }, options as never),
          op.xrp.transfer({ to: other, amount: '2' }),
        ]),
      ).rejects.toThrow(
        new IntentValidationError(
          `xrp.transfer: the \`${option}\` option cannot be set on a batched operation. ` +
            'Only `from` and `sponsor` apply to a single operation; the rest belong to the Batch.',
        ),
      )
      expect(ledger.submitted).toHaveLength(0)
    },
  )

  it('offers only `from` as an operation option at compile time', async () => {
    const { client, addresses } = await batchClient()
    const result = await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: other, amount: '1' }, { from: addresses[0] }),
      op.xrp.transfer({ to: other, amount: '2' }),
    ])
    expect(result.intent.status).toBe('success')

    await expect(
      client.batch.submit('allOrNothing', (op) => [
        // @ts-expect-error -- `dryRun` is a whole-submission option, not offered here
        op.xrp.transfer({ to: other, amount: '1' }, { dryRun: false }),
        op.xrp.transfer({ to: other, amount: '2' }),
      ]),
    ).rejects.toBeInstanceOf(IntentValidationError)
  })

  it('accepts an operation once: the same one cannot be two inner transactions', async () => {
    const { client, ledger } = await batchClient()
    await expect(
      client.batch.submit('allOrNothing', (op) => {
        const payment = op.xrp.transfer({ to: other, amount: '1' })
        return [payment, payment]
      }),
    ).rejects.toThrow(/each used once/u)
    expect(ledger.submitted).toHaveLength(0)
  })

  it('refuses an operation built for another Batch', async () => {
    // An operation keeps the account it was built for. Carried into a Batch
    // submitted by someone else, that account would silently co-sign it.
    const { client, ledger, addresses } = await batchClient({ signerCount: 2 })
    let carried: BatchOperation | undefined
    await client.batch.submit('allOrNothing', (op) => {
      carried = op.xrp.transfer({ to: other, amount: '5' })
      return [
        op.xrp.transfer({ to: other, amount: '1' }),
        op.xrp.transfer({ to: other, amount: '2' }),
      ]
    })
    expect(ledger.submitted).toHaveLength(1)

    await expect(
      client.batch.submit(
        'allOrNothing',
        (op) => [
          carried as BatchOperation,
          op.xrp.transfer({ to: other, amount: '2' }),
        ],
        { from: addresses[1] },
      ),
    ).rejects.toThrow(/only accepts operations made by the builder/u)
    expect(ledger.submitted).toHaveLength(1)
  })

  it('rejects something that is not an operation from the builder', async () => {
    const { client } = await batchClient()
    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: other, amount: '1' }),
        { label: 'xrp.transfer' },
      ]),
    ).rejects.toThrow(/only accepts operations made by the builder/u)
  })

  it('does not raise an unhandled rejection for an invalid operation that is never submitted', async () => {
    const { client } = await batchClient()
    const unhandled: unknown[] = []
    const listener = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)
    try {
      // The callback throws after queueing an invalid operation, so that
      // operation's failure is never awaited by submit.
      await expect(
        client.batch.submit('allOrNothing', (op) => {
          op.account.set({})
          throw new Error('caller changed its mind')
        }),
      ).rejects.toThrow('caller changed its mind')
      await new Promise((resolve) => {
        setImmediate(resolve)
      })
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', listener)
    }
  })

  it('the same builder method can be queued more than once', async () => {
    const { client, ledger } = await batchClient()
    await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: other, amount: '1' }),
      op.xrp.transfer({ to: other, amount: '1' }),
    ])
    // Identical operations are still two transactions, with their own sequences.
    const inners = ledger
      .lastBatch()
      .RawTransactions.map((raw) => raw.RawTransaction)
    expect(inners.map((inner) => inner.Sequence)).toEqual([11, 12])
  })
})

import { secp256k1 } from '@noble/curves/secp256k1'
import { verify } from 'ripple-keypairs'
import {
  BatchFlags,
  GlobalFlags,
  MPTokenAuthorizeFlags,
  Wallet,
  decodeAccountID,
  encodeForSigning,
  encodeForSigningBatch,
  hashes,
} from 'xrpl'
import type { Batch, Transaction } from 'xrpl'

import {
  AccountNotFoundError,
  BATCH_NOT_APPLIED,
  BatchFailedError,
  BatchOutcomeUnknownError,
  ExternalSigner,
  IntentValidationError,
  SignerCapabilityError,
} from '../../../src/index.js'
import type { BatchMode, BatchStatus } from '../../../src/index.js'
import { makeCustodian } from '../client/test-utils.js'

import {
  BATCH_LEDGER_INDEX,
  OUTER_HASH,
  batchClient,
  failureOf,
  sorted,
} from './batch-fixture.js'

const MPT_ID = '0000012FFD9EE5DA93AC614B4DB94D7E0FCE415CA51BED47'

/**
 * The bytes a co-signer signs for a Batch (Batch v1.1), rebuilt from the
 * submitted transaction.
 *
 * @param batch - The submitted Batch.
 * @param batchAccount - The co-signer's account.
 * @returns The signing payload, hex.
 */
function cosignPayload(batch: Batch, batchAccount: string): string {
  return encodeForSigningBatch({
    account: batch.Account,
    sequence: batch.Sequence,
    flags: batch.Flags,
    txIDs: batch.RawTransactions.map((raw) =>
      hashes.hashSignedTx(raw.RawTransaction),
    ),
    batchAccount,
  } as unknown as Transaction)
}

describe('batch.submit — single account', () => {
  it('submits one signed Batch carrying every operation in order', async () => {
    const { client, ledger, addresses, wallets } = await batchClient()
    const [alice] = addresses
    const bob = Wallet.generate().classicAddress

    const result = await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: bob, amount: '10' }),
      op.token.unauthorize({ mptIssuanceId: MPT_ID }),
    ])

    expect(ledger.submitted).toHaveLength(1)
    const batch = ledger.lastBatch()
    expect(batch.TransactionType).toBe('Batch')
    expect(batch.Account).toBe(alice)
    expect(batch.Flags).toBe(BatchFlags.tfAllOrNothing)
    expect(batch.SigningPubKey).toBe(wallets[0].publicKey)
    expect(batch.BatchSigners).toBeUndefined()

    const inners = batch.RawTransactions.map((raw) => raw.RawTransaction)
    expect(inners.map((inner) => inner.TransactionType)).toEqual([
      'Payment',
      'MPTokenAuthorize',
    ])
    // Every inner transaction is marked as such, keeping its own flags.
    expect(inners[0].Flags).toBe(GlobalFlags.tfInnerBatchTxn)
    expect(inners[1].Flags).toBe(
      GlobalFlags.tfInnerBatchTxn + MPTokenAuthorizeFlags.tfMPTUnauthorize,
    )
    // The outer transaction takes the next sequence; inner ones follow it.
    expect(inners.map((inner) => inner.Sequence)).toEqual([11, 12])
    for (const inner of inners) {
      expect(inner.Account).toBe(alice)
      expect(inner.Fee).toBe('0')
      expect(inner.SigningPubKey).toBe('')
      expect(inner.TxnSignature).toBeUndefined()
    }

    expect(result.txHash).toBe(OUTER_HASH)
    expect(result.source).toBe('xrpld')
    expect(result.idempotencyKey).toEqual(expect.any(String))
    expect(result.intent).toStrictEqual({
      mode: 'allOrNothing',
      status: 'success',
      steps: inners.map((inner) => ({
        hash: hashes.hashSignedTx(inner),
        transactionType: inner.TransactionType,
        account: alice,
        result: 'tesSUCCESS',
        applied: true,
      })),
    })
  })

  it('prices the Batch for no co-signers and nothing else is autofilled', async () => {
    const { client, ledger } = await batchClient()
    const bob = Wallet.generate().classicAddress
    await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: bob, amount: '1' }),
      op.xrp.transfer({ to: bob, amount: '2' }),
    ])
    // The operations are never autofilled on their own, only the whole Batch.
    expect(ledger.autofills).toHaveLength(1)
    expect(ledger.autofills[0].transaction.TransactionType).toBe('Batch')
    expect(ledger.autofills[0].signersCount).toBe(0)
  })

  it('looks every inner transaction up in the ledger the Batch landed in', async () => {
    const { client, ledger } = await batchClient()
    const bob = Wallet.generate().classicAddress
    const result = await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: bob, amount: '1' }),
      op.xrp.transfer({ to: bob, amount: '2' }),
    ])
    const lookups = ledger.requests.filter((req) => req.command === 'tx')
    expect(lookups.map((req) => String(req.transaction))).toEqual(
      result.intent.steps.map((step) => step.hash),
    )
    for (const lookup of lookups) {
      expect(lookup.min_ledger).toBe(BATCH_LEDGER_INDEX)
      expect(lookup.max_ledger).toBe(BATCH_LEDGER_INDEX)
    }
  })

  it.each<[BatchMode, number]>([
    ['allOrNothing', BatchFlags.tfAllOrNothing],
    ['onlyOne', BatchFlags.tfOnlyOne],
    ['untilFailure', BatchFlags.tfUntilFailure],
    ['independent', BatchFlags.tfIndependent],
  ])('sets the %s flag on the outer transaction', async (mode, flag) => {
    const { client, ledger } = await batchClient()
    const bob = Wallet.generate().classicAddress
    await client.batch.submit(mode, (op) => [
      op.xrp.transfer({ to: bob, amount: '1' }),
      op.xrp.transfer({ to: bob, amount: '2' }),
    ])
    expect(ledger.lastBatch().Flags).toBe(flag)
  })

  it('uses the given idempotency key and submitting account', async () => {
    const { client, ledger, addresses } = await batchClient({ signerCount: 2 })
    const [, bob] = addresses
    const carol = Wallet.generate().classicAddress
    const result = await client.batch.submit(
      'allOrNothing',
      (op) => [
        op.xrp.transfer({ to: carol, amount: '1' }),
        op.xrp.transfer({ to: carol, amount: '2' }),
      ],
      { from: bob, idempotencyKey: 'retry-1' },
    )
    // Operations without their own `from` act as the Batch's account, so this
    // stays a single-account Batch with no co-signers.
    const batch = ledger.lastBatch()
    expect(batch.Account).toBe(bob)
    expect(batch.BatchSigners).toBeUndefined()
    expect(result.intent.steps.map((step) => step.account)).toEqual([bob, bob])
    expect(result.idempotencyKey).toBe('retry-1')
  })

  it('accepts an async callback', async () => {
    const { client } = await batchClient()
    const bob = Wallet.generate().classicAddress
    const result = await client.batch.submit('allOrNothing', async (op) => [
      op.xrp.transfer({ to: bob, amount: '1' }),
      op.xrp.transfer({ to: bob, amount: '2' }),
    ])
    expect(result.intent.status).toBe('success')
  })
})

describe('batch.submit — outcome', () => {
  const bob = Wallet.generate().classicAddress

  it.each<[BatchMode, Array<string | undefined>, BatchStatus]>([
    ['onlyOne', [undefined, 'tesSUCCESS', undefined], 'success'],
    [
      'untilFailure',
      ['tesSUCCESS', 'tecUNFUNDED_PAYMENT', undefined],
      'partial',
    ],
    [
      'independent',
      ['tecUNFUNDED_PAYMENT', 'tesSUCCESS', 'tesSUCCESS'],
      'partial',
    ],
    ['independent', ['tesSUCCESS', 'tesSUCCESS', 'tesSUCCESS'], 'success'],
  ])('%s with inner results %j ends %s', async (mode, innerResults, status) => {
    const { client } = await batchClient({ innerResults })
    const result = await client.batch.submit(mode, (op) => [
      op.xrp.transfer({ to: bob, amount: '1' }),
      op.xrp.transfer({ to: bob, amount: '2' }),
      op.xrp.transfer({ to: bob, amount: '3' }),
    ])
    expect(result.intent.status).toBe(status)
    expect(result.intent.steps.map((step) => step.result)).toEqual(
      innerResults.map((inner) => inner ?? BATCH_NOT_APPLIED),
    )
    // A tec result is recorded on the ledger; a left-out transaction is not.
    expect(result.intent.steps.map((step) => step.applied)).toEqual(
      innerResults.map((inner) => inner !== undefined),
    )
  })

  it('throws BatchFailedError when an allOrNothing Batch applies nothing', async () => {
    const { client } = await batchClient({
      innerResults: [undefined, undefined],
    })
    const failure = await failureOf(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: bob, amount: '2' }),
      ]),
    )

    expect(failure).toBeInstanceOf(BatchFailedError)
    const error = failure as BatchFailedError
    expect(error.txHash).toBe(OUTER_HASH)
    expect(error.outcome.mode).toBe('allOrNothing')
    expect(error.outcome.status).toBe('failed')
    expect(error.outcome.steps.map((step) => step.result)).toEqual([
      BATCH_NOT_APPLIED,
      BATCH_NOT_APPLIED,
    ])
    expect(error.message).toMatch(/no inner transaction succeeded/u)
    // allOrNothing leaves no trace of which transaction failed; say so.
    expect(error.message).toMatch(/without recording which one or why/u)
  })

  it('does not count an inner transaction that another Batch applied', async () => {
    // Both are on the ledger, but the ledger credits the first to another Batch.
    const { client } = await batchClient({
      innerParents: ['C'.repeat(64), undefined],
    })

    const result = await client.batch.submit('independent', (op) => [
      op.xrp.transfer({ to: bob, amount: '1' }),
      op.xrp.transfer({ to: bob, amount: '2' }),
    ])

    expect(result.intent.status).toBe('partial')
    expect(
      result.intent.steps.map((step) => [step.result, step.applied]),
    ).toEqual([
      [BATCH_NOT_APPLIED, false],
      ['tesSUCCESS', true],
    ])
  })

  it('recognises its own Batch as the parent whatever the letter case', async () => {
    const { client } = await batchClient({
      innerParents: [OUTER_HASH.toLowerCase(), OUTER_HASH],
    })

    const result = await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: bob, amount: '1' }),
      op.xrp.transfer({ to: bob, amount: '2' }),
    ])

    expect(result.intent.status).toBe('success')
    expect(result.intent.steps.map((step) => step.applied)).toEqual([
      true,
      true,
    ])
  })

  it('throws BatchFailedError when every inner transaction fails in another mode', async () => {
    const { client } = await batchClient({
      innerResults: ['tecUNFUNDED_PAYMENT', 'tecNO_DST'],
    })
    const failure = await failureOf(
      client.batch.submit('independent', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: bob, amount: '2' }),
      ]),
    )

    expect(failure).toBeInstanceOf(BatchFailedError)
    const error = failure as BatchFailedError
    expect(error.message).toMatch(
      /Payment tecUNFUNDED_PAYMENT, Payment tecNO_DST/u,
    )
    expect(error.message).not.toMatch(/without recording/u)
    expect(error.outcome.steps.every((step) => step.applied)).toBe(true)
  })
})

describe('batch.submit — when the result cannot be read', () => {
  const bob = Wallet.generate().classicAddress

  afterEach(() => {
    jest.useRealTimers()
  })

  it('says the Batch landed and must not be resubmitted, with its hashes', async () => {
    jest.useFakeTimers()
    const lookupFailure = new Error('websocket was closed')
    const { client, ledger } = await batchClient({ lookupFailure })

    const pending = failureOf(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: bob, amount: '2' }),
      ]),
    )
    await jest.advanceTimersByTimeAsync(10_000)
    const failure = await pending

    // The transaction was sent exactly once and is on the ledger; a bare
    // transport error here would invite a retry that pays everything twice.
    expect(ledger.submitted).toHaveLength(1)
    expect(failure).toBeInstanceOf(BatchOutcomeUnknownError)
    const unknown = failure as BatchOutcomeUnknownError
    expect(unknown.txHash).toBe(OUTER_HASH)
    expect(unknown.cause).toBe(lookupFailure)
    expect(unknown.innerHashes).toEqual(
      ledger
        .lastBatch()
        .RawTransactions.map((raw) => hashes.hashSignedTx(raw.RawTransaction)),
    )
  })
})

describe('batch.submit — multiple accounts', () => {
  it('collects a co-signature from every other account with an operation', async () => {
    const { client, ledger, addresses, wallets } = await batchClient({
      signerCount: 3,
    })
    const [alice, bob, carol] = addresses

    const result = await client.batch.submit('allOrNothing', (op) => [
      op.xrp.transfer({ to: bob, amount: '3' }),
      op.xrp.transfer({ to: carol, amount: '2' }, { from: bob }),
      op.xrp.transfer({ to: alice, amount: '1' }, { from: carol }),
      op.xrp.transfer({ to: alice, amount: '1' }, { from: bob }),
    ])

    // The fee must cover one extra signature per co-signer.
    expect(ledger.autofills[0].signersCount).toBe(2)

    const batch = ledger.lastBatch()
    const signers = (batch.BatchSigners ?? []).map((entry) => entry.BatchSigner)
    // The submitter signs the outer transaction, not a BatchSigner entry.
    expect(sorted(signers.map((signer) => signer.Account))).toEqual(
      sorted([bob, carol]),
    )
    // The ledger requires co-signers in ascending account-id order.
    const ids = signers.map((signer) =>
      Buffer.from(decodeAccountID(signer.Account)).toString('hex'),
    )
    expect(ids).toEqual(sorted(ids))

    for (const signer of signers) {
      const wallet = wallets.find(
        (candidate) => candidate.classicAddress === signer.Account,
      )
      expect(signer.SigningPubKey).toBe(wallet?.publicKey)
      expect(
        verify(
          cosignPayload(batch, signer.Account),
          signer.TxnSignature as string,
          signer.SigningPubKey as string,
        ),
      ).toBe(true)
    }

    // Each account's inner sequences are consecutive, independent of the rest.
    expect(result.intent.steps.map((step) => step.account)).toEqual([
      alice,
      bob,
      carol,
      bob,
    ])
    expect(
      batch.RawTransactions.map((raw) => raw.RawTransaction.Sequence),
    ).toEqual([11, 50, 50, 51])
  })

  it('lets an external signer submit, with a local account co-signing', async () => {
    const privateKey = secp256k1.utils.randomPrivateKey()
    const publicKey = Buffer.from(secp256k1.getPublicKey(privateKey, true))
      .toString('hex')
      .toUpperCase()
    const external = await ExternalSigner.create({
      signer: {
        algorithm: 'secp256k1',
        publicKey: async () => publicKey,
        signDigest: async (digest) => secp256k1.sign(digest, privateKey),
      },
    })
    const { client, ledger, addresses, wallets } = await batchClient({
      extraSigners: [external],
    })
    const [alice] = addresses
    const kms = external.primary.address

    const result = await client.batch.submit(
      'allOrNothing',
      (op) => [
        op.xrp.transfer({ to: alice, amount: '1' }),
        op.xrp.transfer({ to: kms, amount: '1' }, { from: alice }),
      ],
      { from: kms },
    )

    expect(result.intent.steps.map((step) => step.account)).toEqual([
      kms,
      alice,
    ])
    const batch = ledger.lastBatch()
    // The external key signs the outer transaction...
    expect(batch.Account).toBe(kms)
    expect(batch.SigningPubKey).toBe(publicKey)
    const { TxnSignature, ...unsigned } = batch
    expect(
      verify(encodeForSigning(unsigned), TxnSignature as string, publicKey),
    ).toBe(true)
    // ...and the local account co-signs.
    const [cosigner] = (batch.BatchSigners ?? []).map(
      (entry) => entry.BatchSigner,
    )
    expect(batch.BatchSigners).toHaveLength(1)
    expect(cosigner.Account).toBe(alice)
    expect(
      verify(
        cosignPayload(batch, alice),
        cosigner.TxnSignature as string,
        wallets[0].publicKey,
      ),
    ).toBe(true)
  })

  it('refuses a co-signer whose signer cannot co-sign a Batch', async () => {
    const custodial = Wallet.generate().classicAddress
    const { client, ledger } = await batchClient({
      extraSigners: [makeCustodian('palisade-custody', [custodial])],
    })
    const bob = Wallet.generate().classicAddress
    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: bob, amount: '1' }, { from: custodial }),
      ]),
    ).rejects.toThrow(
      new SignerCapabilityError(
        `${custodial} must sign this Batch (it has a transaction in it, or ` +
          'sponsors one), but its signer (palisade-custody) cannot co-sign a ' +
          'Batch yet.',
      ),
    )
    expect(ledger.submitted).toHaveLength(0)
  })

  it('refuses a submitting account held by a custodian', async () => {
    const custodial = Wallet.generate().classicAddress
    const { client, ledger } = await batchClient({
      extraSigners: [makeCustodian('ripple-custody', [custodial])],
    })
    const bob = Wallet.generate().classicAddress
    await expect(
      client.batch.submit(
        'allOrNothing',
        (op) => [
          op.xrp.transfer({ to: bob, amount: '1' }),
          op.xrp.transfer({ to: bob, amount: '2' }),
        ],
        { from: custodial },
      ),
    ).rejects.toThrow(/A ripple-custody account cannot submit a Batch yet/u)
    expect(ledger.submitted).toHaveLength(0)
  })

  it('rejects an operation from an account the client does not hold', async () => {
    const { client } = await batchClient()
    const stranger = Wallet.generate().classicAddress
    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: stranger, amount: '1' }),
        op.xrp.transfer({ to: stranger, amount: '1' }, { from: stranger }),
      ]),
    ).rejects.toBeInstanceOf(AccountNotFoundError)
  })
})

describe('batch.submit — validation', () => {
  const bob = Wallet.generate().classicAddress

  it.each([0, 1, 9])(
    'rejects %d operations without submitting',
    async (count) => {
      const { client, ledger } = await batchClient()
      await expect(
        client.batch.submit('allOrNothing', (op) =>
          Array.from({ length: count }, () =>
            op.xrp.transfer({ to: bob, amount: '1' }),
          ),
        ),
      ).rejects.toThrow(
        new IntentValidationError(
          `A Batch takes 2 to 8 operations; got ${count}.`,
        ),
      )
      expect(ledger.autofills).toHaveLength(0)
      expect(ledger.submitted).toHaveLength(0)
    },
  )

  it('accepts the maximum of 8 operations', async () => {
    const { client, ledger } = await batchClient()
    const result = await client.batch.submit('independent', (op) =>
      Array.from({ length: 8 }, () =>
        op.xrp.transfer({ to: bob, amount: '1' }),
      ),
    )
    expect(result.intent.steps).toHaveLength(8)
    expect(ledger.lastBatch().RawTransactions).toHaveLength(8)
  })

  it('rejects an unknown mode', async () => {
    const { client } = await batchClient()
    await expect(
      client.batch.submit('atomic' as BatchMode, (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: bob, amount: '2' }),
      ]),
    ).rejects.toThrow(/Unknown Batch mode 'atomic'/u)
  })

  it('rejects a callback that does not return an array', async () => {
    const { client } = await batchClient()
    await expect(
      client.batch.submit('allOrNothing', (() => undefined) as never),
    ).rejects.toThrow(/must return an array of operations/u)
  })

  it('reports an invalid operation from submit, and submits nothing', async () => {
    const { client, ledger } = await batchClient()
    await expect(
      client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        // Account.set with no parameters is rejected by the method itself.
        op.account.set({}),
      ]),
    ).rejects.toThrow(/Account.set requires at least one parameter/u)
    expect(ledger.submitted).toHaveLength(0)
  })
})

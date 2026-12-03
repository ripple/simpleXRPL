import { randomBytes } from 'node:crypto'

import { ed25519 } from '@noble/curves/ed25519'
import { secp256k1 } from '@noble/curves/secp256k1'
import type { Wallet } from 'xrpl'

import {
  BATCH_NOT_APPLIED,
  BatchFailedError,
  ExternalSigner,
  LocalSigner,
  SimpleXRPL,
  XrplLedger,
} from '../../src/index.js'
import type {
  EcdsaSignature,
  ExternalSignerPort,
  SimpleXRPLClient,
} from '../../src/index.js'
import {
  TESTNET_WS,
  ensureFunded,
  fundedClientWithSigners,
} from '../helpers/testnet.js'

const LIVE_TIMEOUT_MS = 180_000
const HASH = /^[0-9A-F]{64}$/u

/** More XRP than a faucet-funded account holds, so a payment of it fails. */
const UNAFFORDABLE_XRP = '999999'

/**
 * An external signer over a fresh in-process secp256k1 key, standing in for a
 * KMS/HSM: it only ever sees digests.
 *
 * @returns The port.
 */
function secp256k1Port(): ExternalSignerPort {
  const privateKey = secp256k1.utils.randomPrivateKey()
  const publicKeyHex = Buffer.from(secp256k1.getPublicKey(privateKey, true))
    .toString('hex')
    .toUpperCase()
  return {
    algorithm: 'secp256k1',
    publicKey: async (): Promise<string> => publicKeyHex,
    async signDigest(digest: Uint8Array): Promise<EcdsaSignature> {
      const signature = secp256k1.sign(digest, privateKey)
      return { r: signature.r, s: signature.s }
    },
  }
}

/**
 * An external signer over a fresh in-process ed25519 key.
 *
 * @returns The port.
 */
function ed25519Port(): ExternalSignerPort {
  const privateKey = Uint8Array.from(randomBytes(32))
  const publicKeyHex =
    `ED${Buffer.from(ed25519.getPublicKey(privateKey)).toString('hex')}`.toUpperCase()
  return {
    algorithm: 'ed25519',
    publicKey: async (): Promise<string> => publicKeyHex,
    signMessage: async (message: Uint8Array): Promise<Uint8Array> =>
      ed25519.sign(message, privateKey),
  }
}

/**
 * Await a promise that is expected to reject, and return what it rejected with.
 *
 * @param promise - The promise.
 * @returns The rejection reason, or `undefined` if it resolved.
 */
async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

describe('Batch (live testnet)', () => {
  let client: SimpleXRPLClient
  let alice: string
  let bob: string
  let carol: string

  /** The hash of every Batch Alice submits, oldest first. */
  const aliceBatches: string[] = []

  beforeAll(async () => {
    const fixture = await fundedClientWithSigners(3)
    ;({ client } = fixture)
    ;[alice, bob, carol] = fixture.wallets.map(
      (wallet: Wallet) => wallet.classicAddress,
    )
  }, LIVE_TIMEOUT_MS)

  afterAll(async () => {
    await client.disconnect()
  })

  it(
    'submits a single-account allOrNothing Batch and reports every inner transaction',
    async () => {
      const result = await client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: carol, amount: '2' }),
        op.account.set({ domain: 'example.com' }),
      ])

      expect(result.source).toBe('xrpld')
      expect(result.txHash).toMatch(HASH)
      expect(result.intent.mode).toBe('allOrNothing')
      expect(result.intent.status).toBe('success')
      expect(result.intent.steps.map((step) => step.transactionType)).toEqual([
        'Payment',
        'Payment',
        'AccountSet',
      ])
      for (const step of result.intent.steps) {
        expect(step.hash).toMatch(HASH)
        expect(step.hash).not.toBe(result.txHash)
        expect(step.account).toBe(alice)
        expect(step.result).toBe('tesSUCCESS')
        expect(step.applied).toBe(true)
      }

      // The same Batch, read back from the ledger by hash.
      aliceBatches.push(result.txHash as string)
      const read = await client.batch.retrieve({
        hash: result.txHash as string,
      })
      expect(read.batchID).toBe(result.txHash)
      expect(read.data?.outer).toEqual({
        hash: result.txHash,
        account: alice,
        mode: 'allOrNothing',
        result: 'tesSUCCESS',
        ledgerIndex: expect.any(Number),
      })
      expect(read.data?.status).toBe('success')
      expect(read.data?.inner).toEqual(result.intent.steps)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'throws BatchFailedError when an allOrNothing Batch fails, with nothing applied',
    async () => {
      const failure = await failureOf(
        client.batch.submit('allOrNothing', (op) => [
          op.xrp.transfer({ to: bob, amount: '1' }),
          op.xrp.transfer({ to: carol, amount: UNAFFORDABLE_XRP }),
        ]),
      )

      expect(failure).toBeInstanceOf(BatchFailedError)
      const error = failure as BatchFailedError
      // The outer Batch is on the ledger even though it did nothing.
      expect(error.txHash).toMatch(HASH)
      expect(error.outcome.status).toBe('failed')
      expect(error.outcome.steps).toHaveLength(2)
      for (const step of error.outcome.steps) {
        expect(step.result).toBe(BATCH_NOT_APPLIED)
        expect(step.applied).toBe(false)
      }

      // Read back, the outer transaction succeeded and nothing inside it did.
      aliceBatches.push(error.txHash as string)
      const read = await client.batch.retrieve({ hash: error.txHash as string })
      expect(read.data?.outer.result).toBe('tesSUCCESS')
      expect(read.data?.status).toBe('failed')
      expect(read.data?.inner).toEqual(error.outcome.steps)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'returns a partial outcome in independent mode, recording the failed transaction',
    async () => {
      const result = await client.batch.submit('independent', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: carol, amount: UNAFFORDABLE_XRP }),
      ])

      expect(result.intent.status).toBe('partial')
      const [paid, unfunded] = result.intent.steps
      expect(paid.result).toBe('tesSUCCESS')
      // A tec result fails, but is recorded on the ledger and uses a sequence.
      expect(unfunded.result).toMatch(/^tec/u)
      expect(unfunded.applied).toBe(true)

      aliceBatches.push(result.txHash as string)
      const read = await client.batch.retrieve({
        hash: result.txHash as string,
      })
      expect(read.data?.outer.mode).toBe('independent')
      expect(read.data?.status).toBe('partial')
      expect(read.data?.inner).toEqual(result.intent.steps)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'stops at the first failure in untilFailure mode',
    async () => {
      const result = await client.batch.submit('untilFailure', (op) => [
        op.xrp.transfer({ to: bob, amount: '1' }),
        op.xrp.transfer({ to: carol, amount: UNAFFORDABLE_XRP }),
        op.xrp.transfer({ to: bob, amount: '1' }),
      ])

      expect(result.intent.status).toBe('partial')
      expect(result.intent.steps.map((step) => step.applied)).toEqual([
        true,
        true,
        false,
      ])
      expect(result.intent.steps[2].result).toBe(BATCH_NOT_APPLIED)

      // The transaction the mode left out is not on the ledger, and is still
      // listed when the Batch is read back.
      aliceBatches.push(result.txHash as string)
      const read = await client.batch.retrieve({
        hash: result.txHash as string,
      })
      expect(read.data?.inner).toEqual(result.intent.steps)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'co-signs a multi-account Batch across local signers',
    async () => {
      // Alice submits and pays the fee; Bob and Carol each have a transaction
      // in the Batch, so each co-signs it.
      const result = await client.batch.submit('allOrNothing', (op) => [
        op.xrp.transfer({ to: bob, amount: '3' }),
        op.xrp.transfer({ to: carol, amount: '2' }, { from: bob }),
        op.xrp.transfer({ to: alice, amount: '1' }, { from: carol }),
      ])

      expect(result.intent.status).toBe('success')
      expect(result.intent.steps.map((step) => step.account)).toEqual([
        alice,
        bob,
        carol,
      ])
      aliceBatches.push(result.txHash as string)
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'lists the Batches an account submitted, newest first, with no signer',
    async () => {
      expect(aliceBatches.length).toBeGreaterThan(0)
      const reader = await SimpleXRPL.init({
        xrpldUrl: TESTNET_WS,
        ledger: new XrplLedger(TESTNET_WS),
      })
      try {
        const listed = await reader.account.listBatches({ account: alice })

        expect(listed.batches).toEqual(Array.from(aliceBatches).reverse())
        expect(listed.hasMore).toBe(false)
        expect(listed.cursor).toBeUndefined()
        for (const batch of listed.data) {
          expect(batch.result).toBe('tesSUCCESS')
          expect(batch.ledgerIndex).toEqual(expect.any(Number))
          expect(batch.innerCount).toBeGreaterThanOrEqual(2)
        }
        // Bob co-signed one of those Batches but submitted none himself.
        const bobs = await reader.account.listBatches({ account: bob })
        expect(bobs.batches).toEqual([])

        // One Batch per call, following the cursor to the start of history.
        const walked: string[] = []
        let page = await reader.account.listBatches({
          account: alice,
          limit: 1,
        })
        walked.push(...page.batches)
        while (page.cursor !== undefined) {
          // eslint-disable-next-line no-await-in-loop -- each call needs the previous cursor
          page = await reader.account.listBatches({
            account: alice,
            limit: 1,
            cursor: page.cursor,
          })
          walked.push(...page.batches)
        }
        expect(walked).toEqual(listed.batches)
      } finally {
        await reader.disconnect()
      }
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'co-signs and submits with external (KMS-style) signers on both curves',
    async () => {
      const secp = await ExternalSigner.create({ signer: secp256k1Port() })
      const ed = await ExternalSigner.create({ signer: ed25519Port() })
      const local = await fundedClientWithSigners(1)
      await local.client.disconnect()
      await ensureFunded(secp.primary.address)
      await ensureFunded(ed.primary.address)

      const mixed = await SimpleXRPL.init({
        xrpldUrl: TESTNET_WS,
        signers: [
          LocalSigner.fromSeed(local.wallets[0].seed as string),
          secp,
          ed,
        ],
        ledger: new XrplLedger(TESTNET_WS),
      })
      await mixed.connect()
      const dave = local.wallets[0].classicAddress
      try {
        // A local account submits; both external accounts co-sign.
        const cosigned = await mixed.batch.submit('allOrNothing', (op) => [
          op.xrp.transfer({ to: secp.primary.address, amount: '1' }),
          op.xrp.transfer(
            { to: dave, amount: '1' },
            { from: secp.primary.address },
          ),
          op.xrp.transfer(
            { to: dave, amount: '1' },
            { from: ed.primary.address },
          ),
        ])
        expect(cosigned.intent.status).toBe('success')

        // An external account submits; the local account co-signs.
        const submitted = await mixed.batch.submit(
          'allOrNothing',
          (op) => [
            op.xrp.transfer({ to: dave, amount: '1' }),
            op.xrp.transfer(
              { to: ed.primary.address, amount: '1' },
              { from: dave },
            ),
          ],
          { from: { signer: secp } },
        )
        expect(submitted.intent.status).toBe('success')
        expect(submitted.intent.steps[0].account).toBe(secp.primary.address)
      } finally {
        await mixed.disconnect()
      }
    },
    LIVE_TIMEOUT_MS,
  )
})

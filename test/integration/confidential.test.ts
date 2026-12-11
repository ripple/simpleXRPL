import { secp256k1 } from '@noble/curves/secp256k1'
import { Client, Wallet } from 'xrpl'

import {
  ExternalSigner,
  IntentValidationError,
  LocalSigner,
  SimpleXRPL,
  XrplLedger,
  mpt,
} from '../../src/index.js'
import type {
  EcdsaSignature,
  ExternalSignerPort,
  SimpleXRPLClient,
} from '../../src/index.js'

/**
 * Confidential MPT end to end, for a locally signed account and one signed by
 * an external (KMS-style) key.
 *
 * The public Testnet doesn't have the ConfidentialTransfer amendment yet, so
 * this suite runs against Devnet instead of the tier's usual endpoint. Point it
 * at another network with `XRPL_CONFIDENTIAL_WS`. It checks the amendment
 * first and passes without doing anything when the network lacks it.
 */
const DEFAULT_CONFIDENTIAL_WS = 'wss://s.devnet.rippletest.net:51233'

// eslint-disable-next-line n/no-process-env -- the live harness reads its target endpoint from the environment
const CONFIDENTIAL_WS = process.env.XRPL_CONFIDENTIAL_WS
const WS = CONFIDENTIAL_WS ?? DEFAULT_CONFIDENTIAL_WS

const LIVE_TIMEOUT_MS = 300_000
const HASH = /^[0-9A-F]{64}$/u
const AMENDMENT = 'ConfidentialTransfer'

const METADATA = {
  ticker: 'CONF',
  name: 'Confidential Test Token',
  icon: 'https://example.org/icon.png',
  asset_class: 'other',
  issuer_name: 'Example Co.',
} as const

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

/** The funded wallets a run starts from, or nothing when it cannot run. */
interface Funded {
  readonly issuer: Wallet
  readonly alice: Wallet
}

/**
 * Fund the two local accounts, unless the network lacks the amendment.
 *
 * @returns The funded wallets, or `undefined` when the amendment is not enabled.
 */
async function fundIfSupported(): Promise<Funded | undefined> {
  const faucet = new Client(WS)
  await faucet.connect()
  try {
    const response = await faucet.request({
      command: 'feature',
      feature: AMENDMENT,
    })
    // Keyed by amendment hash; older servers put the map on the result itself.
    const result = response.result as unknown as Record<string, unknown>
    const features = (result.features ?? result) as Record<
      string,
      { enabled?: boolean }
    >
    const enabled = Object.values(features).some(
      (amendment) => amendment.enabled ?? false,
    )
    if (!enabled) {
      return undefined
    }
    const issuer = (await faucet.fundWallet()).wallet
    const alice = (await faucet.fundWallet()).wallet
    return { issuer, alice }
  } finally {
    await faucet.disconnect()
  }
}

/** The accounts of one run: a local issuer and holder, an external holder. */
interface World {
  readonly client: SimpleXRPLClient
  readonly issuer: string
  readonly alice: string
  readonly bob: string
}

/**
 * Build a client holding the issuer and Alice locally and Bob on an external
 * signer, with Bob funded from the issuer and a confidential key per account.
 *
 * @param funded - The faucet-funded local wallets.
 * @returns The connected client and its three accounts.
 */
async function buildWorld(funded: Funded): Promise<World> {
  const external = await ExternalSigner.create({ signer: secp256k1Port() })
  const client = await SimpleXRPL.init({
    xrpldUrl: WS,
    signers: [
      LocalSigner.fromSeed(funded.issuer.seed as string),
      LocalSigner.fromSeed(funded.alice.seed as string),
      external,
    ],
    ledger: new XrplLedger(WS),
  })
  await client.connect()
  const world = {
    client,
    issuer: funded.issuer.classicAddress,
    alice: funded.alice.classicAddress,
    bob: external.primary.address,
  }
  // The payment that creates Bob's account is validated before it returns.
  await client.xrp.transfer({ to: world.bob, amount: '30' })
  await client.account.createConfidentialKey()
  await client.account.createConfidentialKey({ account: world.alice })
  await client.account.createConfidentialKey({ account: world.bob })
  return world
}

describe('Token confidential MPT (live devnet)', () => {
  it(
    'issues, converts, transfers, converts back, and claws back',
    async () => {
      const funded = await fundIfSupported()
      if (funded === undefined) {
        // eslint-disable-next-line no-console -- a run that did nothing must say so
        console.warn(`${AMENDMENT} is not enabled on ${WS}; nothing was run.`)
        return
      }
      const { client, issuer, alice, bob } = await buildWorld(funded)
      // The auditor only reads, so its account needs no funds and no signer.
      const auditor = await client.account.createConfidentialKey({
        account: Wallet.generate().classicAddress,
      })
      const reader = await SimpleXRPL.init({
        xrpldUrl: WS,
        ledger: new XrplLedger(WS),
        confidentialKeys: { [auditor.account]: auditor.seed as string },
      })
      try {
        // The issuance is created, then its keys are registered.
        const issued = await client.token.issue({
          assetScale: 0,
          metadata: METADATA,
          allowConfidentialBalance: true,
          auditorEncryptionKey: auditor.publicKey,
        })
        const mptIssuanceId = issued.intent.mptIssuanceId
        const asset = mpt(mptIssuanceId, 0)
        expect(issued.intent.confidentialKeysTxHash).toMatch(HASH)
        const token = await client.token.retrieve({ mptIssuanceId })
        expect(token.data).toMatchObject({
          issuer,
          canHoldConfidentialBalance: true,
          auditorEncryptionKey: auditor.publicKey,
        })

        await client.token.authorize({ mptIssuanceId }, { from: alice })
        await client.token.authorize({ mptIssuanceId }, { from: bob })
        await client.token.transfer({
          to: alice,
          amount: { asset, value: '1000' },
        })

        // The issuer holds no confidential balance of its own token.
        const refused = await failureOf(
          client.token.convertToConfidential({
            amount: { asset, value: '1' },
          }),
        )
        expect(refused).toBeInstanceOf(IntentValidationError)

        // Alice moves 600 out of sight; Bob (external signer) converts nothing
        // and only registers his key, which is what lets him receive.
        const converted = await client.token.convertToConfidential(
          { amount: { asset, value: '600' } },
          { from: alice },
        )
        expect(converted.intent.keyRegistered).toBe(true)
        await client.token.convertToConfidential(
          { amount: { asset, value: '0' } },
          { from: bob },
        )
        const afterConvert = await client.token.retrieveConfidentialBalance({
          mptIssuanceId,
          holder: alice,
        })
        expect(afterConvert.data).toMatchObject({
          spending: '0',
          inbox: '600',
          total: '600',
          decryptedAs: 'holder',
        })

        // Converted funds land in the inbox, so the transfer merges first.
        const sent = await client.token.confidentialTransfer(
          { to: bob, amount: { asset, value: '250' } },
          { from: alice },
        )
        expect(sent.txHash).toMatch(HASH)
        expect(sent.intent.mergeTxHash).toMatch(HASH)

        // Bob converts part of what he received back, signing externally.
        const back = await client.token.convertToPublic(
          { amount: { asset, value: '100' } },
          { from: bob },
        )
        expect(back.intent.mergeTxHash).toMatch(HASH)
        const bobBalance = await client.token.retrieveConfidentialBalance({
          mptIssuanceId,
          holder: bob,
        })
        expect(bobBalance.data).toMatchObject({
          spending: '150',
          inbox: '0',
          total: '150',
        })
        const bobHoldings = await client.token.list({ account: bob })
        const bobHolding = bobHoldings.data.find(
          (entry) => entry.tokenID === mptIssuanceId,
        )
        expect(bobHolding).toMatchObject({
          balance: '100',
          hasConfidentialBalance: true,
        })

        // The auditor's key reads the total, and nothing finer.
        const audited = await reader.token.retrieveConfidentialBalance({
          mptIssuanceId,
          holder: alice,
        })
        expect(audited.data).toMatchObject({
          decryptedAs: 'auditor',
          total: '350',
        })
        expect(audited.data).not.toHaveProperty('spending')

        // The issuer burns Alice's whole confidential balance, locking first.
        const clawed = await client.token.confidentialClawback({
          mptIssuanceId,
          holder: alice,
        })
        expect(clawed.intent.amount).toBe('350')
        expect(clawed.intent.lockTxHash).toMatch(HASH)
        const afterClawback = await client.token.retrieve({ mptIssuanceId })
        expect(afterClawback.data).toMatchObject({
          confidentialOutstandingAmount: '150',
        })
      } finally {
        await reader.disconnect()
        await client.disconnect()
      }
    },
    LIVE_TIMEOUT_MS,
  )

  it(
    'runs confidential operations atomically inside a Batch',
    async () => {
      const funded = await fundIfSupported()
      if (funded === undefined) {
        // eslint-disable-next-line no-console -- a run that did nothing must say so
        console.warn(`${AMENDMENT} is not enabled on ${WS}; nothing was run.`)
        return
      }
      const { client, alice, bob } = await buildWorld(funded)
      try {
        const issued = await client.token.issue({
          assetScale: 0,
          metadata: METADATA,
          allowConfidentialBalance: true,
        })
        const mptIssuanceId = issued.intent.mptIssuanceId
        const asset = mpt(mptIssuanceId, 0)
        await client.token.authorize({ mptIssuanceId }, { from: alice })
        await client.token.authorize({ mptIssuanceId }, { from: bob })
        await client.token.transfer({
          to: alice,
          amount: { asset, value: '1000' },
        })
        await client.token.convertToConfidential(
          { amount: { asset, value: '600' } },
          { from: alice },
        )

        // One Batch, submitted by Alice and co-signed by Bob's external key:
        // Bob registers his confidential key, Alice merges what she converted
        // and pays him out of it. The send is proven against the balance the
        // merge leaves and encrypted to the key Bob's conversion registers,
        // neither of which is on the ledger when the Batch is built.
        const paid = await client.batch.submit(
          'allOrNothing',
          (op) => [
            op.token.convertToConfidential(
              { amount: { asset, value: '0' } },
              { from: bob },
            ),
            op.token.mergeInbox({ mptIssuanceId }),
            op.token.confidentialTransfer({
              to: bob,
              amount: { asset, value: '250' },
            }),
            op.xrp.transfer({ to: bob, amount: '1' }),
          ],
          { from: alice },
        )
        expect(paid.intent.status).toBe('success')
        expect(paid.intent.steps.map((step) => step.result)).toEqual(
          Array.from({ length: 4 }, () => 'tesSUCCESS'),
        )
        const aliceBalance = await client.token.retrieveConfidentialBalance({
          mptIssuanceId,
          holder: alice,
        })
        expect(aliceBalance.data).toMatchObject({ spending: '350', inbox: '0' })

        // Bob submits a Batch of his own, signing externally.
        const back = await client.batch.submit(
          'allOrNothing',
          (op) => [
            op.token.mergeInbox({ mptIssuanceId }),
            op.token.convertToPublic({ amount: { asset, value: '100' } }),
          ],
          { from: bob },
        )
        expect(back.intent.status).toBe('success')
        const bobBalance = await client.token.retrieveConfidentialBalance({
          mptIssuanceId,
          holder: bob,
        })
        expect(bobBalance.data).toMatchObject({ spending: '150', inbox: '0' })

        // The issuer locks Alice and burns her confidential balance at once.
        const clawed = await client.batch.submit('allOrNothing', (op) => [
          op.token.lock({ mptIssuanceId, holder: alice }),
          op.token.confidentialClawback({ mptIssuanceId, holder: alice }),
        ])
        expect(clawed.intent.status).toBe('success')
        const token = await client.token.retrieve({ mptIssuanceId })
        expect(token.data).toMatchObject({
          confidentialOutstandingAmount: '150',
        })
      } finally {
        await client.disconnect()
      }
    },
    LIVE_TIMEOUT_MS,
  )
})

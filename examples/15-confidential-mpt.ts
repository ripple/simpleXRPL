/**
 * Confidential MPT balances and transfers (XLS-96).
 *
 * A token issued with `allowConfidentialBalance` lets holders move part of
 * their balance out of public view. Confidential amounts are stored encrypted
 * on the ledger; who pays whom stays visible, how much does not.
 *
 * Each account that takes part has a confidential key, separate from the key
 * that signs its transactions. The SDK keeps confidential keys in this process
 * whichever signer the account uses, so these operations run for accounts
 * signed locally or by an external signer (KMS/HSM). Ripple Custody and
 * Palisade accounts are not supported yet.
 *
 * The ledger needs the ConfidentialTransfer amendment, which Devnet has.
 */
import { LocalSigner, MultiStepFailureError, SimpleXRPL, mpt } from 'simplexrpl'

// `XRPL_ISSUER_SEED`, `XRPL_ALICE_SEED` and `XRPL_BOB_SEED`: three funded
// Devnet accounts. The first seed found is the primary account (the issuer).
const client = await SimpleXRPL.init({
  xrpldUrl: 'wss://s.devnet.rippletest.net:51233',
  signers: [LocalSigner.fromEnv()],
})
const [, alice, bob] = await client.signers[0].listAccounts()

// --- Confidential keys -------------------------------------------------------
// `createConfidentialKey` generates a key and binds it to an account on this
// client. (For a Ripple Custody account it has Custody create and keep the
// key instead, and returns no seed.) Nothing reaches the ledger yet. Store
// each `seed` like any other secret: it is the only thing that can spend or
// read the account's confidential balance, and a key registered on the ledger
// cannot be replaced.
const issuerKey = await client.account.createConfidentialKey()
const aliceKey = await client.account.createConfidentialKey({
  account: alice.address,
})
const bobKey = await client.account.createConfidentialKey({
  account: bob.address,
})
console.log('issuer confidential key:', issuerKey.publicKey)

// Save `issuerKey.seed`, `aliceKey.seed` and `bobKey.seed` to your secret
// store here. On the next start, hand the stored seeds back instead of creating new keys:
//
//   await SimpleXRPL.init({
//     ...,
//     confidentialKeys: { [alice.address]: aliceSeed, [bob.address]: bobSeed },
//   })
//
// or bind one later with `client.account.bindConfidentialKey({ seed, account })`.

// --- Issue a token that allows confidential balances --------------------------
// Two transactions: the issuance, then the issuer's key. The issuer's key
// defaults to the one bound to the issuer account. Pass `auditorEncryptionKey`
// to let a third party read every holder's total; it can't be added later.
let mptIssuanceId: string
try {
  const issued = await client.token.issue({
    assetScale: 2,
    allowConfidentialBalance: true,
    metadata: {
      ticker: 'CONF',
      name: 'Confidential Example Token',
      icon: 'https://example.org/icon.png',
      asset_class: 'other',
      issuer_name: 'Example Co.',
    },
  })
  mptIssuanceId = issued.intent.mptIssuanceId
  console.log('issued:', mptIssuanceId, issued.intent.confidentialKeysTxHash)
} catch (error) {
  // The issuance exists but its keys were not registered. Don't issue again:
  // find the issuance with `token.list({ role: 'issuer' })` and finish with
  // `token.enableConfidential({ mptIssuanceId })`.
  if (error instanceof MultiStepFailureError) {
    console.log('created, keys missing:', error.committed[0].txHash)
  }
  throw error
}
const asset = mpt(mptIssuanceId, 2)

// Holders opt in and receive a public balance, as with any MPT.
await client.token.authorize({ mptIssuanceId }, { from: alice.address })
await client.token.authorize({ mptIssuanceId }, { from: bob.address })
await client.token.transfer({
  to: alice.address,
  amount: { asset, value: '1000' },
})

// --- Public → confidential ----------------------------------------------------
// The amount converted is visible; what happens to it afterwards is not. An
// account's first conversion also registers its confidential key.
await client.token.convertToConfidential(
  { amount: { asset, value: '600' } },
  { from: alice.address },
)

// An account can only receive confidential transfers once its key is on the
// ledger. Converting `'0'` registers the key without moving anything.
await client.token.convertToConfidential(
  { amount: { asset, value: '0' } },
  { from: bob.address },
)

// --- Confidential transfer ------------------------------------------------------
// Incoming funds (conversions included) land in an inbox and must be merged
// into the spendable balance before they can be sent. By default the SDK
// merges first, as a separate transaction, when the inbox holds anything; the
// merge's hash is reported in `intent.mergeTxHash`.
const sent = await client.token.confidentialTransfer(
  { to: bob.address, amount: { asset, value: '250' } },
  { from: alice.address },
)
console.log('sent:', sent.txHash, 'after merge:', sent.intent.mergeTxHash)

// --- Reading a confidential balance ----------------------------------------------
// Amounts are in base units (here hundredths: scale 2). The holder's key reads
// the spendable balance and the inbox. The issuer's key, or an auditor's, reads
// only the total. With none of those keys bound, only the ciphertexts come back.
const balance = await client.token.retrieveConfidentialBalance({
  mptIssuanceId,
  holder: bob.address,
})
console.log(
  'bob:',
  balance.data?.spending,
  'spendable,',
  balance.data?.inbox,
  'in the inbox, read as',
  balance.data?.decryptedAs,
)

// --- Confidential → public ------------------------------------------------------
// Merges Bob's inbox first, then moves 100.00 back to his public balance.
await client.token.convertToPublic(
  { amount: { asset, value: '100' } },
  { from: bob.address },
)

// `mergeInbox` does the merge on its own, for example to keep an account's
// spendable balance current without sending anything.
await client.token.mergeInbox({ mptIssuanceId }, { from: bob.address })

// --- Inside a Batch ---------------------------------------------------------------
// The confidential operations can go in a Batch, alongside any other
// operation. Each is exactly one transaction there, so nothing is merged
// automatically: queue the merge yourself, ahead of the operation that spends.
// The send below is proven against the balance the merge leaves behind, and the
// two land together or not at all.
await client.token.convertToConfidential(
  { amount: { asset, value: '100' } },
  { from: alice.address },
)
const settled = await client.batch.submit(
  'allOrNothing',
  (op) => [
    op.token.mergeInbox({ mptIssuanceId }),
    op.token.confidentialTransfer({
      to: bob.address,
      amount: { asset, value: '50' },
    }),
  ],
  { from: alice.address },
)
console.log('batch:', settled.txHash, settled.intent.status)

// --- Confidential clawback -------------------------------------------------------
// The issuer burns a holder's whole confidential balance; a partial amount is
// not possible, and the public balance is untouched. The holder is locked
// first, so the balance cannot change while it is being read, and stays locked
// afterwards: release it with `token.unlock`.
const clawed = await client.token.confidentialClawback({
  mptIssuanceId,
  holder: alice.address,
})
console.log(
  'clawed back',
  clawed.intent.amount,
  'base units from',
  alice.address,
)
await client.token.unlock({ mptIssuanceId, holder: alice.address })

await client.disconnect()

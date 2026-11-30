/**
 * Submit several operations as one Batch transaction (XLS-56).
 *
 * `client.batch.submit` takes a mode and a callback. The callback receives a
 * builder (`op` here) carrying the same write methods as the client's
 * verticals; each one queues its transaction instead of submitting it. Nothing
 * is signed or sent until the callback returns, and the whole array goes to the
 * ledger as a single transaction.
 */
import {
  BatchFailedError,
  BatchOutcomeUnknownError,
  LocalSigner,
  SimpleXRPL,
} from 'simplexrpl'

// `XRPL_TREASURY_SEED` and `XRPL_DESK_SEED`: two funded testnet accounts. The
// first seed found is the primary account.
const client = await SimpleXRPL.init({
  xrpldUrl: 'wss://s.altnet.rippletest.net:51233',
  signers: [LocalSigner.fromEnv()],
})
const [treasury, desk] = await client.signers[0].listAccounts()
const supplier = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'

// --- One account: pay two parties, or neither ------------------------------
// The mode decides what happens when an operation fails:
//   allOrNothing  every operation succeeds, or none is applied
//   onlyOne       the first operation to succeed is the only one applied
//   untilFailure  operations apply in order until the first failure
//   independent   every operation is attempted regardless of the others
try {
  const paid = await client.batch.submit('allOrNothing', (op) => [
    op.xrp.transfer({ to: supplier, amount: '25' }),
    op.xrp.transfer({ to: desk.address, amount: '10' }),
    op.account.set({ requireDest: true }),
  ])
  // The outer Batch transaction, and one step per operation, in order.
  console.log('batch:', paid.txHash, paid.intent.status)
  for (const step of paid.intent.steps) {
    console.log(' ', step.transactionType, step.result, step.hash)
  }
} catch (error) {
  // No operation succeeded. The Batch itself is still on the ledger (and its
  // fee is spent); `outcome.steps` says what happened to each operation.
  if (error instanceof BatchFailedError) {
    console.log('batch did nothing:', error.txHash, error.outcome.steps)
  } else if (error instanceof BatchOutcomeUnknownError) {
    // The Batch is on the ledger, but its results could not be read back. Do
    // not submit it again: look the inner transactions up by hash instead.
    console.log('check these by hash:', error.txHash, error.innerHashes)
  } else {
    throw error
  }
}

// --- Two accounts: both payments happen, or neither -------------------------
// An operation acts as the Batch's account unless it names its own `from`.
// Every other account with an operation co-signs the Batch; the Batch's account
// submits it and pays the whole fee. Both accounts must be held by signers on
// this client.
const settled = await client.batch.submit('allOrNothing', (op) => [
  op.xrp.transfer({ to: desk.address, amount: '50' }),
  op.xrp.transfer({ to: supplier, amount: '20' }, { from: desk.address }),
])
console.log('settled:', settled.intent.status)

// --- Partial outcomes -------------------------------------------------------
// `untilFailure` and `independent` can end with only some operations applied.
// That returns normally with status `partial`: check each step.
const sweep = await client.batch.submit('independent', (op) => [
  op.xrp.transfer({ to: supplier, amount: '5' }),
  op.xrp.transfer({ to: desk.address, amount: '5' }),
])
for (const step of sweep.intent.steps) {
  // `applied` is false for an operation the ledger left out entirely; a failed
  // operation that is recorded on the ledger (a `tec` result) is still applied.
  console.log(step.transactionType, step.result, step.applied)
}

await client.disconnect()

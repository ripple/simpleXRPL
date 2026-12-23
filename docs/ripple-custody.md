# Ripple Custody

`RippleCustody` signs and submits through Ripple Custody.
Writes from the verticals map to native Custody operations where Custody has
one, and beyond the verticals the whole Custody API is available, typed from
the bundled spec.

- [Setting up](#setting-up)
- [Calling the Custody API](#calling-the-custody-api)
- [Accounts and endpoints by id](#accounts-and-endpoints-by-id)
- [XRPL transaction orders](#xrpl-transaction-orders)
- [Waiting on intents](#waiting-on-intents)
- [Dry runs](#dry-runs)
- [Batch](#batch)
- [Confidential MPT balances](#confidential-mpt-balances)
- [Quarantined transfers](#quarantined-transfers)
- [Lists, lookups, and account keys](#lists-lookups-and-account-keys)
- [Creating an API key](#creating-an-api-key)
- [API key in an HSM or KMS](#api-key-in-an-hsm-or-kms)
- [Custody versions](#custody-versions)
- [Errors](#errors)

## Setting up

`RippleCustody.fromEnv()` reads its configuration from the environment:

| Variable                          |                                                                                                                                                |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `RIPPLE_CUSTODY_GATEWAY_URL`      | The Custody API gateway (HTTPS).                                                                                                               |
| `RIPPLE_CUSTODY_AUTH_TOKEN_URL`   | The full OAuth token endpoint, not the auth server's base URL.                                                                                 |
| `RIPPLE_CUSTODY_AUTH_SIGNING_KEY` | The API user's private key: the PEM itself, a path to a `.pem` file, or an AWS Secrets Manager secret ARN. Not read when a `signer` is passed. |
| `RIPPLE_CUSTODY_DOMAIN_ID`        | Optional: the Custody domain. Left out, the domain holding the `primary` address is used.                                                      |
| `RIPPLE_CUSTODY_AUTH_CLIENT_ID`   | Optional: the OAuth client id; defaults to `customer_api`.                                                                                     |

```ts
import { RippleCustody, SimpleXRPL } from 'simplexrpl'

const custody = await RippleCustody.fromEnv({ primary: 'r...' })
const client = await SimpleXRPL.init({
  xrpldUrl: 'wss://s.altnet.rippletest.net:51233',
  signers: [custody],
})
```

`RippleCustody.create()` takes the same settings as options. Each Custody
request is abandoned after 30 s; `requestTimeoutMs` changes that. `debug` logs
the HTTP traffic with credentials masked; see
[Debug logging](../README.md#debug-logging).

## Calling the Custody API

Beyond the verticals, a `RippleCustody` exposes the whole Custody API, typed
from the bundled spec:

```ts
// Any endpoint by operationId, or by method and path (including the ones
// with no operationId, such as user invitations).
await custody.api.call('getIntent', { path: { domainId, intentId } })
await custody.api.request('GET', '/v1/domains/{domainId}/users/invitations', {
  path: { domainId },
})

// Governed intents, signed with the API user key. The returned intentId is
// the handle for reading, awaiting, approving, or rejecting the intent.
const { intentId } = await custody.api.propose(payload)
await custody.api.approve(intentId, { reason: 'within limits' })
await custody.api.reject(intentId, { reason: 'unexpected destination' })
```

`approve` and `reject` fetch the intent and sign the decision for you; the API
user must be allowed to decide on that intent under its policy.

## Accounts and endpoints by id

In the methods listed below, a Ripple Custody account can name the other party
by its Custody id instead of its address: `{ accountId }` for an account in the
same domain, or `{ endpointId }` for an endpoint. The id is Custody's own (a
UUID), not an alias.

```ts
await client.xrp.transfer({ to: { endpointId }, amount: '10' })

await client.token.transfer(
  { to: { accountId: holderId }, amount: units },
  { from: { accountId: treasuryId } },
)
```

The SDK looks the id up in Custody and builds the transaction with the address
it stands for; the result reports that address (`result.intent.to`). Where
Custody's own operation takes a destination, the id is sent on as well, so the
intent Custody stores names the endpoint or account and not a bare address.

The id reaches Custody on:

- `to` of `xrp.transfer`, `token.transfer` and `iou.transfer`;
- `holder` of `token.clawback`, `token.grantHolder`, `token.revokeHolder`,
  `token.lock`, `token.unlock` and `iou.clawback`;
- `authorize` and `unauthorize` of `account.depositPreauth`.

Elsewhere Custody's operation takes an address only, so the id is looked up
and the address is sent: `holder` of `iou.authorize`, `iou.lock` and
`iou.unlock`, `regularKey` of `account.setRegularKey`, the parties of the
`credential` methods, and the `credList` issuers of `domain.create` and
`domain.setCredentials`.

Every other address parameter takes an address only, including `destination`
of `account.activate` and the confidential token methods.

- **Your own accounts:** `from: { accountId }` picks the source account, and
  `account: { accountId }` names one in a read
  (`client.account.retrieve({ account: { accountId } })`). The account must be
  one this client discovered.
- **Lookups:** an account id resolves to the account's address on the source
  account's ledger. An endpoint must be registered on that ledger too. An id
  the domain doesn't hold, or a value that isn't a Custody id, throws
  `IntentValidationError` before anything is proposed.
- **Destination tags:** an endpoint can carry its own destination tag. Custody
  does not add that tag to the payment by itself, so the SDK does: paying
  `{ endpointId }` sets the endpoint's tag on the payment. Pass
  `destinationTag` for any other destination. A `destinationTag` that differs
  from the endpoint's own throws `IntentValidationError`; to send a different
  tag, pay the address. A tagged endpoint is refused as a `regularKey`: a tag
  marks an address many parties share, and its key would be able to sign for
  your account.
- **Changes after the lookup:** the SDK looks the id up when you call the
  method, and Custody resolves it again when it builds the transaction. Once
  the transaction is validated, the SDK compares the two. If the party or a
  payment's destination tag differs (the endpoint was edited while the intent
  waited for approval, say), the call throws `PartyMismatchError`. The
  transaction is on the ledger at that point, so read it by the hash in the
  message; don't submit again. The check runs in the call that submits: an
  intent that was still pending when that call gave up, and that you follow
  later with `client.intent.await`, is not checked.
- **Retries:** a retry with the same `idempotencyKey` looks the id up again.
  If the account or endpoint was removed since, the retry throws
  `IntentValidationError` without reaching the original intent; follow that
  one with `client.intent.await(intentId)`.
- **Batch:** ids work inside `client.batch.submit` when a Ripple Custody
  account submits the Batch, including one that other accounts co-sign. The id
  reaches Custody for operations that act as an account of the submitting
  custodian. For any other operation in the Batch, and for a Batch submitted
  by another kind of signer, the id is looked up and the address is used.
- **Other signers:** local, external (KMS/HSM) and Palisade accounts take
  addresses only. Passing an id from one of them throws
  `SignerCapabilityError`.

## XRPL transaction orders

The verticals build an XRPL transaction for you. To send Custody's own XRPL
operation exactly as Custody defines it — for example an `MPTokenIssuanceCreate`
with your own flags, or a `Payment` with a field the verticals don't set — use
`api.proposeTransactionOrder`. It looks up the Custody account that holds the
sending address, fills in what Custody requires (`Priority: Low` fee and no
memos, unless you set them), and signs and proposes the order:

```ts
const { intentId } = await custody.api.proposeTransactionOrder(
  {
    account: 'r...', // the sending address
    operation: {
      type: 'Payment',
      destination: { type: 'Endpoint', endpointId },
      amount: '1000',
      currency: { type: 'MultiPurposeToken', issuanceId },
    },
  },
  { dryRun: true }, // check with Custody first
)
```

With `dryRun: true`, Custody checks the order first; if it would fail, a
`DryRunFailedError` is thrown and nothing is proposed. The other options are the
same as `api.propose`'s. `id` is the idempotency key, and the returned
`intentId` is also the order id, which the on-chain transaction is filed under
(`client.intent.awaitOnChain(intentId)`).

## Waiting on intents

To find out how an intent ended, `api.waitForIntent` reports the outcome
instead of throwing. A rejected, expired, or failed intent, or one still
pending when the wait runs out, comes back as an answer:

```ts
const outcome = await custody.api.waitForIntent(intentId, { timeoutMs: 30_000 })
// → { status, isTerminal, isSuccess, reason, intent }
if (!outcome.isSuccess) console.log(outcome.reason)

// Or propose and wait in one call.
const result = await custody.api.proposeAndWait(payload)
```

An intent still `Open` when the wait ends is most likely waiting for a person
to approve it, so keep the `intentId` and check back later.
`client.intent.outcome(intentId)` does the same from a `SimpleXRPL` client.

## Dry runs

`api.dryRun` asks Custody whether an intent would go through, without creating
it, and returns the verdict instead of throwing. `api.dryRunTransaction` does
the same for an XRPL transaction, and includes the fee estimate:

```ts
const check = await custody.api.dryRunTransaction(payment, { ledgerId: 'xrpl' })
// → { success, errors, result, estimate: { fee, minimumCostInDrops, ... } }
```

To pre-flight a single vertical write, pass `dryRun: true`, e.g.
`client.xrp.transfer(params, { dryRun: true })`. If the dry-run fails, the
write throws a `DryRunFailedError` (carrying Custody's full response) and
nothing is submitted. This works for Ripple Custody accounts; other signers
reject the option.

## Batch

`client.batch.submit` works from a Ripple Custody account on an instance that
has the Batch operation. No official release has it yet, only pre-release
builds; on an instance whose version is known to lack it, the call throws
`UnsupportedInVersionError` before anything is sent.

```ts
const result = await client.batch.submit('allOrNothing', (op) => [
  op.xrp.transfer({ to: alice, amount: '10' }),
  op.token.transfer({ to: bob, amount: units }),
])
result.intentId // the one governed intent the whole Batch went through
result.intent.steps // one entry per operation: hash, result, applied
```

Custody builds the Batch transaction itself, as a single
`v0_CreateTransactionOrder` intent, so the Batch goes through the account's
approval policy as a whole.

- **Operations:** the ones Custody has a native operation for: payments, trust
  lines, offers, account settings, deposit pre-authorization, clawback and the
  MPT operations. Credential and permissioned-domain operations, `cancelOffer`
  and `setRegularKey` are refused before anything is proposed; there is no raw
  signing inside a Batch. Memos and source tags can't be set on a batched
  operation either.
- **One account:** when every operation belongs to the submitting account,
  Custody assigns all the sequence numbers.
- **Several accounts:** the SDK fixes every sequence number from the ledger, asks
  Custody (a dry-run) what each other account must sign, and recomputes those
  bytes from your operations. If they differ, it throws
  `BatchSigningMismatchError` and nothing is signed. Otherwise each account
  co-signs and the Batch is proposed with the signatures.
  - A local or external (KMS/HSM) account signs with its own key.
  - A Ripple Custody account signs through a `v0_SignManifest` intent, which
    needs `allowRawSigning: true` on its signer: Custody signs those bytes
    without its policies being able to inspect them.
  - Because the sequence numbers are read from the ledger, don't run other
    transactions from the same accounts while the Batch is pending approval.
    The Batch also carries the ledger's usual expiry (about a minute), so it
    must be approved and submitted within that window.
  - The network must accept the current Batch co-signature format (the one
    `xrpl` 5.3 produces). On a network that only accepts the earlier format,
    Custody takes the Batch but never broadcasts it, and `submit` ends in
    `IntentPendingError`.
- **Retries:** the Batch's intent id is its `idempotencyKey`, so a Batch is
  never proposed twice. Submitting again with the same key resolves the
  existing intent. If the first attempt stopped before it was proposed,
  co-signers are asked to sign again. A key reused for different operations
  throws `BatchMismatchError` instead of returning the first Batch's results.
- **A co-signer that does not sign** (a rejected or still-pending approval)
  throws `BatchCosignError`; the Batch is then not proposed.
- **Confidential MPT operations:** only a transfer; see
  [In a Batch](#confidential-mpt-balances) below.
- **Not covered yet:** tickets on your own operations, and auto-release of
  quarantined payments made inside a Batch.

## Confidential MPT balances

The [confidential token methods](../README.md#confidential-mpt-balances) work
from a Ripple Custody account on an instance that has the confidential
operations. No official release has them yet, only pre-release builds; on an
instance whose version is known to lack them, each call throws
`UnsupportedInVersionError` before anything is proposed.

```ts
// Custody creates and keeps the key; only its public half comes back.
const { publicKey } = await client.account.createConfidentialKey()

await client.token.convertToConfidential({ amount: { asset, value: '600' } })
await client.token.confidentialTransfer({
  to: bob,
  amount: { asset, value: '250' },
})
```

Custody holds the account's confidential key, reads the balances and builds
every proof. The SDK sends only the amount and the other party, as one
`v0_CreateTransactionOrder` intent per transaction, so each goes through the
account's approval policy.

- **Keys:** `account.createConfidentialKey` proposes a
  `v0_ProvisionElGamalKeyPair` intent and returns the public key, with no
  `seed`: the private half never leaves Custody. An account that already has a
  key gets it back and nothing is proposed. If the intent waits for an
  approval the call throws `IntentPendingError`; call it again once the intent
  has executed, not before, since a call made while the first intent is still
  open proposes a second one. Custody takes no key from outside:
  `account.bindConfidentialKey` throws for a Custody account, and a
  `confidentialKeys` entry for one is ignored.
- **First conversion:** Custody registers an account's key on the ledger with
  a conversion of 0. It sends a first conversion of an amount without the
  key, and the ledger rejects that, so for an account with no key on the
  ledger yet `token.convertToConfidential` converts 0 first and then the
  amount: one more transaction, whose hash comes back as
  `intent.keyRegistrationTxHash`.
- **Issuing:** create the key for the issuer account first. `token.issue` with
  `allowConfidentialBalance` and `token.enableConfidential` register the key
  Custody holds as the issuer key, so leave `issuerEncryptionKey` out.
- **Enabling later:** `token.enableConfidential` registers the keys of a token
  that was created with `allowConfidentialBalance`. Turning confidential
  balances on for a token created without them throws `SignerCapabilityError`:
  the pre-release builds accept that order and then never broadcast it.
- **Merging:** only the key can tell an emptied inbox from a full one, so
  `confidentialTransfer` and `convertToPublic` merge first whenever the ledger
  has an inbox value for the account, which is one more transaction. Pass
  `mergeFirst: false` when you know there is nothing to merge, and when you
  retry a call whose merge already went through: the idempotency key covers
  the operation itself, not the merge ahead of it.
- **No checks on the amount:** the SDK can't see a Custody account's balance,
  so an amount larger than the balance is not caught before it is proposed,
  and neither is a clawback of a holder with nothing to take, unless the
  token has no confidential balance outstanding at all. How Custody reports
  such a failure has not been confirmed on the pre-release builds.
- **Clawback:** the amount burned is read from the validated transaction and
  returned in `intent.amount`. The holder is locked first, as for any signer
  (`lockHolderFirst`), and stays locked if the clawback then fails; unlock
  with `token.unlock`.
- **Reading balances:** `token.retrieveConfidentialBalance` asks Custody what
  the balance of one of this client's Custody accounts decrypts to, since the
  key stays in Custody. The ciphertexts are still returned in `data.raw`.
  - `data.spending` is the balance Custody keeps for the account under the
    token's confidential ticker. Custody's record can trail the ledger by a
    few seconds after a transaction. It is `undefined` when Custody has no
    confidential ticker for the token.
  - `data.inbox` is decrypted by Custody on request, which took about eight
    seconds on the pre-release builds. The public API has no call for it, so
    this one read uses Custody's internal API. It is `undefined` when the
    instance does not offer that call to the API user.
  - `data.total` is set when both are.
  - The read throws if the decryption fails, or does not finish within
    `defaultTimeoutMs`.
  - Another holder's balance stays encrypted, unless its key, the issuer's
    or the auditor's is bound on the client.
- **Destinations:** `to` and `holder` take an XRPL address, and a confidential
  transfer can't carry a `destinationTag`.
- **Timing:** on the pre-release builds a transaction that carries a proof
  took about a minute to land, and the others about half that. A confidential
  operation therefore waits at least five minutes, or `defaultTimeoutMs` if
  that is longer. A call that runs out of time throws `IntentPendingError`
  and the intent carries on. If a merge or a lock had already landed by then,
  the error is a `MultiStepFailureError` with the `IntentPendingError` in
  `failed.error` and the landed step in `committed`.
- **In a Batch:** `token.confidentialTransfer` can go in `batch.submit` when a
  Ripple Custody account submits the Batch. The other confidential operations
  are refused there with `SignerCapabilityError`: Custody doesn't carry them
  inside a Batch. Submit them on their own.

  ```ts
  await client.batch.submit('allOrNothing', (op) => [
    op.token.confidentialTransfer({ to: bob, amount }),
    op.xrp.transfer({ to: bob, amount: '1' }),
  ])
  ```

  - **Ticket:** Custody computes the proof ahead of the Batch, bound to a
    ticket of the sending account. The SDK creates that ticket first, which is
    one more transaction and, where a policy asks for one, one more approval.
    To skip it, pass a ticket the account already has as `ticketSequence`. You
    can create several at once with
    `custody.api.proposeTransactionOrder({ account, operation: { type: 'TicketCreate', ticketCount } })`.
  - **Leftover tickets:** a ticket holds an owner reserve until a transaction
    uses it. If the call fails or times out after its ticket was requested,
    the ticket stays on the account (`account_objects` with `type: 'ticket'`
    lists them); pass it to the next attempt.
  - **Other accounts:** the transfer can come from the submitting account or
    from another account of the same Custody signer, which then co-signs as
    described under [Batch](#batch).
  - **Sequence numbers:** the Batch states them, as a co-signed one does, so
    the same limits apply: don't run other transactions from its accounts
    while it is pending, and it must be approved and submitted within about a
    minute.
  - **One transfer per balance:** each proof is computed against the balance
    as it is before the Batch, so a Batch takes one transfer per account and
    token, and `mergeFirst: true` is refused; merge on its own first. The
    receiver must already have a confidential balance.
  - **Retries:** submitting again with the same `idempotencyKey` resolves the
    existing intent. No second ticket is created and no second proof computed.
  - **Timing:** on the pre-release builds such a Batch took about a minute to
    land, and about half a minute more when the SDK created the ticket.

## Sponsorship

The [sponsored fees and reserves](../README.md#sponsored-fees-and-reserves)
methods work from a Ripple Custody account on an instance that has the
sponsorship operations. No official release has them yet, only pre-release
builds. On an instance whose version is known to lack them, a sponsorship
order (`sponsorship.create`, `update`, `delete`, or a write with the `sponsor`
option that Custody takes natively) throws `UnsupportedInVersionError` before
anything is proposed. A sponsored write that goes out by raw signing is not
checked against the version: the ledger decides whether it is valid.

- **Budgets only.** Custody doesn't co-sign as a sponsor, and it can't add a
  sponsor's signature to a transaction it signs. A Custody account is
  sponsored through a budget the sponsor funded with `sponsorship.create`;
  without one, or with a budget that requires the sponsor's signature, the
  call throws `SignerCapabilityError` before anything is proposed.
- **Native orders.** `sponsorship.create`, `update`, and `delete`, and the
  `sponsor` option on other writes, go out as `v0_CreateTransactionOrder`
  intents, so they pass through the account's approval policy.
  `sponsorship.transfer` and `sponsorship.end` have no Custody operation yet
  and need `allowRawSigning`. `sponsorship.end` with `fundShortfall` is
  refused: its Batch would hold a `SponsorshipTransfer`, which a Custody Batch
  can't carry.
- **Confidential operations.** A sponsor on a confidential operation whose key
  Custody holds goes in the order's `sponsorship` parameter, and Custody adds
  it to the transaction it builds. The sponsor pays the fee only.
- **Batches.** A sponsored operation in a Batch from a Custody account goes in
  its entry's `sponsorship` parameter. It must draw on a budget: Custody can't
  collect a sponsor's signature on the Batch.
- **Fees.** Custody sets its own fee on the transactions it builds, which can
  be well above the network minimum. A budget's `maxFeeDrops` must leave room
  for it, or the ledger rejects the sponsored write.
- **Reading back.** `sponsorship.create` reads the new budget after the intent
  executes. Custody can take a few seconds to see a transaction it submitted,
  so the returned `sponsorshipID` can be `undefined`; call
  `sponsorship.retrieve` later to get it.

## Quarantined transfers

Custody can hold an incoming transfer in quarantine. Until it is released, the
funds count as unavailable: spending them fails with not enough available
funds, although the balance is on the ledger.

`listQuarantinedTransfers` returns the held transfers an account can release,
and `releaseQuarantinedTransfers` proposes their release:

```ts
const held = await custody.listQuarantinedTransfers({ account: 'r...' })

if (held.length > 0) {
  const intentId = await custody.releaseQuarantinedTransfers({
    account: 'r...',
    transferIds: held.map((transfer) => transfer.id),
  })
  const outcome = await custody.api.waitForIntent(intentId)
}
```

`releaseQuarantinedTransfers` needs at least one transfer id: Custody would
accept an empty release as a valid intent that releases nothing, so the SDK
throws an `IntentValidationError` instead of proposing it.

Name the account one way: `account` (its XRPL address, looked up in the
custodian's domain) or `accountId` (its Custody account id). Looking an address
up needs Custody 1.21 or later; `accountId` works on every version.

A release is a governed intent, so it runs the account's approval policy like
any other. Custody releases a transfer under the account that received it, so
a transfer sent to another custodied account is listed under that account, not
the sender.

### Releasing automatically after a transfer

Auto-release is off by default. `defaultAutoReleaseQuarantine: true` on
`RippleCustody.create()` / `fromEnv()` turns it on for every `Payment` the
custodian submits. That is each `transfer` verb, and also the payment inside
two multi-step calls: the distribution in `client.iou.issue` and the funding in
`client.account.activate`.

The `autoReleaseQuarantine` option sets it for one call, on any of those:
`client.xrp.transfer`, `client.token.transfer`, `client.iou.transfer`,
`client.iou.issue`, and `client.account.activate`.

```ts
const result = await client.token.transfer(
  { to: 'r...', amount },
  { autoReleaseQuarantine: true },
)
// → result.quarantineReleaseIntentIds: one release intent per receiving account
```

Once the payment confirms, the SDK waits for Custody to record its transfers,
then proposes a release for the ones it quarantined:

- The call takes longer: the wait lasts up to `quarantinePollTimeoutMs` (60 s
  unless set).
- It only proposes. Each release still needs its approvals, so keep the intent
  ids and check them with `api.waitForIntent`.
- It never fails a confirmed payment. If the check or the proposal fails,
  `quarantineReleaseIntentIds` is left out; release by hand instead.
- It covers payments the custodian submits and waits on. For an async
  submission or a raw-signed transaction, release by hand.

A release lifts a hold that Custody's compliance check placed on the funds, so
turn auto-release on only where that is intended.

## Lists, lookups, and account keys

List endpoints return one page at a time. `api.paginate` follows the
`nextStartingAfter` cursor and yields every item, fetching each page only when
the loop needs it:

```ts
for await (const account of custody.api.paginate('getAccounts', {
  path: { domainId },
  query: { limit: 100 },
})) {
  // every account in the domain
}
```

`api.findByAddress` finds the account that holds an address, across every
domain the API user can see:

```ts
const ref = await custody.api.findByAddress('r...', { ledgerId: 'xrpl' })
// → { domainId, accountId, ledgerId, ... }, or undefined if no account holds it
```

It throws if more than one account matches. That includes one account holding
the address on several ledgers, so pass `ledgerId` and/or `domainId` to pick
one.

`api.getPublicKey` reads that account's XRPL public key in the form XRPL uses
(compressed, uppercase hex), e.g. to set up a regular key or a signer list:

```ts
const publicKey = await custody.api.getPublicKey('r...', { ledgerId: 'xrpl' })
// → '02218AB4…'
```

`domainId` is optional when creating a `RippleCustody`. If it's left out, the
domain holding the `primary` address is looked up when the custodian is
created; `custody.domainId` returns it either way.

## Creating an API key

`generateCustodyKeypair` makes a new key pair for an API user, in any of the
three algorithms Custody supports:

```ts
import { generateCustodyKeypair } from 'simplexrpl'

const { privateKey, publicKey } = await generateCustodyKeypair('ed25519') // or 'secp256k1', 'secp256r1'
```

Register `publicKey` (base64 SPKI DER) for the API user in Custody, and store
`privateKey` (PKCS#8 PEM) wherever the SDK reads its signing key from:
`auth.signingKey`, or `RIPPLE_CUSTODY_AUTH_SIGNING_KEY` as the PEM itself, a
path to a `.pem` file, or an AWS Secrets Manager secret ARN. To keep the key in
an HSM or KMS instead, generate it there; see
[API key in an HSM or KMS](#api-key-in-an-hsm-or-kms).

## API key in an HSM or KMS

The Ripple Custody API user's key signs the login challenge and every intent
the SDK proposes. By default it is a PEM key held in the process
(`auth.signingKey`, or `RIPPLE_CUSTODY_AUTH_SIGNING_KEY` with `fromEnv`). To
keep it inside an HSM or KMS instead, pass a `signer`:

```ts
import { RippleCustody } from 'simplexrpl'
import { AwsKmsCustodySigner } from 'simplexrpl/aws-kms'

const signer = await AwsKmsCustodySigner.create({
  keyId: 'alias/custody-api-user', // an ECC_SECG_P256K1 or ECC_NIST_P256 key
  region: 'us-east-1',
})
const custody = await RippleCustody.fromEnv({ primary: 'r...', signer })
```

Other HSMs and KMSs implement `CustodySignerPort`: `algorithm`, `publicKey()`,
and `sign(data, context)`, which runs only the raw signing primitive.

- **secp256k1 and secp256r1** keys receive a 32-byte SHA-256 digest to sign as
  a digest, and return a DER signature.
- **ed25519** keys receive the exact bytes to sign, and return the raw 64-byte
  signature.

`context` (`'auth-challenge'` or `'intent'`) lets an HSM policy treat the two
differently. The SDK checks every signature against the public key before
sending it, so a misconfigured signer fails with a clear error rather than a
401 from Custody.

## Custody versions

Each Custody instance runs its own version, so not every instance serves every
endpoint or operation the SDK knows about. `RippleCustody.create()` reads the
instance's version from the OpenAPI document it serves, and blocks a call the
instance can't handle — an `api.call` endpoint, an `api.propose` intent type, or
a vertical's native XRPL operation — with an `UnsupportedInVersionError` naming
what is missing, before anything is sent.

```ts
const custody = await RippleCustody.fromEnv({ primary: 'r...' })
custody.backendVersion // e.g. '1.43.4'
```

To skip the detection request, pin the version instead; calls are then checked
against data bundled with the SDK (one entry per minor version):

```ts
await RippleCustody.fromEnv({ primary: 'r...', apiVersion: '1.43' })
```

The error also says where the missing piece _is_ available — e.g. `official
1.37+`, or `pre-release Custody builds` for a feature only those have so far. The
full table is in [`custody-endpoints.md`](./custody-endpoints.md).

If the version can't be detected, the SDK emits a single Node warning
(`SIMPLEXRPL_CUSTODY_VERSION_UNDETECTED`) and lets every call through to the
server. `autoDetectVersion: false` turns detection off without the warning, and
`openApiUrl` points it at a different document URL.

## Errors

A failed Custody call throws a `CustodyApiError` whose message leads with
Custody's own reason and explanation:

```
Custody API error (404 EntityNotFoundError): Intent 3f1c… not found.
```

The same parts are fields, beside the full response body: `status`, `reason`,
`detail`, `hint`, and `raw`. `toJSON()` gives a plain object for structured
logs.

A `401` that a token refresh doesn't fix throws a `CustodyAuthError` named for
its reason: `CustodySignatureError` (`InvalidSignatureError`) or
`CustodyPermissionError` (`PermissionDeniedError`). Its `apiError` is the
underlying `CustodyApiError`.

When a failure matches a known Custody server bug, `hint` says how to work
around it. For example, a `quarantineStatus` filter can return a 500 on the
transfers endpoint (`listQuarantinedTransfers` works around that one itself).

A request that gets no response within its timeout throws a
`CustodyTimeoutError`. Its outcome is unknown: Custody may still have processed
it. For an intent proposal, the error carries the `intentId` — check it with
`api.waitForIntent`, or re-submit with that idempotency key, rather than
proposing it again under a new one.

A read (`GET`) the gateway did not answer is sent again, up to four more times
over about seven seconds: when the connection was refused or dropped, or the
gateway answered 502, 503 or 504. This keeps a wait on an intent or a
transaction going through a gateway restart, where one lost status check would
otherwise lose track of a write that goes on to land. A write is never sent
again this way, since Custody may have acted on it.

A failed dry-run pre-flight throws a `DryRunFailedError`, carrying Custody's full
`response`.

A write that named a party [by its Custody id](#accounts-and-endpoints-by-id)
throws a `PartyMismatchError` if the validated transaction went to a different
party than the id resolved to when the write was called.

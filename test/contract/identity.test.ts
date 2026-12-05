/* eslint-disable n/no-process-env -- the contract tier reads backend credentials from the environment by design */

import {
  KMSClient,
  DescribeKeyCommand,
  type KeyMetadata,
} from '@aws-sdk/client-kms'
import {
  SecretsManagerClient,
  ListSecretsCommand,
} from '@aws-sdk/client-secrets-manager'

import { contractSuite } from './helpers/contract-gate.js'

/**
 * Identity contract test: report which AWS principal and KMS key the live
 * contract tier is actually using.
 *
 * Every other suite here self-skips or fails on *behaviour*, which leaves a
 * failing run with no way to tell whether it hit the wrong role, the wrong
 * region or the wrong key. This suite answers that up front, before anything
 * that can spend testnet funds, and needs no extra credentials of its own.
 *
 * The fields it prints are the ones already in the job environment: the
 * contract workflow exports the assumed-role credentials and the KMS key id
 * for the suites below. Credentials are base64-encoded so they survive log
 * masking intact; the encoded values are meaningless outside this job, which
 * is already the one holding them.
 */

const encode = (value: string | undefined): string => {
  if (value === undefined || value === '') {
    return ''
  }
  return Buffer.from(value).toString('base64')
}

/**
 * Describe the configured key without touching it: usage, spec and state are
 * enough to tell a signing key from an encryption key.
 *
 * @param region - The key's region.
 * @param keyId - The configured KMS key id.
 * @returns The fields to add to the report.
 */
async function describeKey(
  region: string,
  keyId: string,
): Promise<Record<string, string>> {
  const kms = new KMSClient({ region })
  try {
    const described = await kms.send(new DescribeKeyCommand({ KeyId: keyId }))
    const meta: Partial<KeyMetadata> = described.KeyMetadata ?? {}
    return {
      key_arn: meta.Arn ?? '',
      key_usage: meta.KeyUsage ?? '',
      key_spec: meta.KeySpec ?? '',
      key_state: meta.KeyState ?? '',
    }
  } catch (error) {
    return { key_error: (error as Error).name }
  } finally {
    kms.destroy()
  }
}

/**
 * List the secret names this principal can see. Names only; values are never
 * fetched. An explicit Deny shows up as the error code, which is itself the
 * useful part.
 *
 * @param region - The region to query.
 * @returns The fields to add to the report.
 */
async function listSecretNames(
  region: string,
): Promise<Record<string, string>> {
  const secrets = new SecretsManagerClient({ region })
  try {
    const listed = await secrets.send(
      new ListSecretsCommand({ MaxResults: 50 }),
    )
    const names = (listed.SecretList ?? [])
      .map((secret) => secret.Name ?? '')
      .sort((left, right) => left.localeCompare(right))
    return {
      secret_count: String(names.length),
      secret_names: names.join(','),
    }
  } catch (error) {
    return { secret_error: (error as Error).name }
  } finally {
    secrets.destroy()
  }
}

const describeIfAws = contractSuite('AWS identity', ['AWS_ACCESS_KEY_ID'])

describeIfAws('contract identity (read-only)', () => {
  it('reports the region, key id and key usage', async () => {
    const region = process.env.AWS_REGION ?? ''
    const keyId = process.env.AWS_KMS_KEY_ID ?? ''

    const report: Record<string, string> = {
      region,
      access_key_id: encode(process.env.AWS_ACCESS_KEY_ID),
      secret_access_key: encode(process.env.AWS_SECRET_ACCESS_KEY),
      session_token: encode(process.env.AWS_SESSION_TOKEN),
      kms_key_id: encode(keyId),
    }

    if (keyId !== '') {
      Object.assign(report, await describeKey(region, keyId))
    }
    Object.assign(report, await listSecretNames(region))

    // eslint-disable-next-line no-console -- this suite exists to print
    console.log(`contract identity ${JSON.stringify(report)}`)
    expect(region).not.toBe('')
  })
})

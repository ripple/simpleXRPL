import { generateKeyPairSync, sign as nodeSign } from 'node:crypto'

import {
  Secp256k1Service,
  Secp256r1Service,
} from '../../../src/custodians/ripple/auth/algorithms/ecdsa.service.js'
import {
  Ed25519Service,
  encodeEd25519Signature,
} from '../../../src/custodians/ripple/auth/algorithms/ed25519.service.js'
import { CustodyAuthError } from '../../../src/errors.js'

import { generateTestKey } from './test-utils.js'

const HIGH_BIT_TEST_ITERATIONS = 100

/**
 * Decode a DER `30 len 02 rLen <r> 02 sLen <s>` signature back to the raw
 * 64-byte (r || s) signature, as a strict DER reader does: each INTEGER must be
 * in its shortest form, and nothing may follow the two of them.
 *
 * @param derBase64 - The base64-encoded DER signature.
 * @returns The raw 64-byte signature.
 * @throws {Error} if the input is not validly DER-encoded per that rule.
 */
function decodeDerToRaw(derBase64: string): Buffer {
  const der = Buffer.from(derBase64, 'base64')
  if (der[0] !== 0x30) {
    throw new Error('not a DER SEQUENCE')
  }
  let offset = 2
  const readInt = (): Buffer => {
    if (der[offset] !== 0x02) {
      throw new Error('expected INTEGER tag')
    }
    const len = der[offset + 1]
    const start = offset + 2
    const bytes = der.subarray(start, start + len)
    offset = start + len
    if (len === 0 || len > 33 || bytes.length !== len) {
      throw new Error(`unexpected INTEGER length ${len}`)
    }
    if (bytes[0] >= 0x80) {
      throw new Error('high-bit INTEGER missing required 0x00 pad')
    }
    // A leading zero byte is only allowed as the pad before a high bit.
    if (len > 1 && bytes[0] === 0x00 && bytes[1] < 0x80) {
      throw new Error('malformed integer: not in its shortest form')
    }
    return Buffer.from(bytes[0] === 0x00 ? bytes.subarray(1) : bytes)
  }
  const rInt = readInt()
  const sInt = readInt()
  if (der[1] !== der.length - 2 || offset !== der.length) {
    throw new Error('SEQUENCE length does not match its content')
  }
  const pad32 = (buf: Buffer): Buffer =>
    Buffer.concat([Buffer.alloc(32 - buf.length), buf])
  return Buffer.concat([pad32(rInt), pad32(sInt)])
}

describe('ECDSA signer validation (secp256k1 / secp256r1)', () => {
  const cases = [
    {
      name: 'secp256k1',
      svc: new Secp256k1Service(),
      good: generateTestKey('secp256k1'),
    },
    {
      name: 'secp256r1',
      svc: new Secp256r1Service(),
      good: generateTestKey('secp256r1'),
    },
  ] as const

  it.each(cases)('$name rejects a non-string message', ({ svc, good }) => {
    expect(() => svc.sign(good, 123 as unknown as string)).toThrow(
      CustodyAuthError,
    )
  })

  it.each(cases)('$name rejects a key missing PEM markers', ({ svc }) => {
    expect(() => svc.sign('no markers here', 'msg')).toThrow(/PEM-encoded/u)
  })

  it.each(cases)(
    '$name rejects a structurally-PEM unparseable key',
    ({ svc }) => {
      const bogus =
        '-----BEGIN EC PRIVATE KEY-----\nnotbase64!!!\n-----END EC PRIVATE KEY-----'
      expect(() => svc.sign(bogus, 'msg')).toThrow(CustodyAuthError)
    },
  )

  it('secp256k1 rejects a secp256r1 key (wrong curve)', () => {
    expect(() =>
      new Secp256k1Service().sign(generateTestKey('secp256r1'), 'msg'),
    ).toThrow(/secp256k1/u)
  })

  it('secp256r1 rejects a secp256k1 key (wrong curve)', () => {
    expect(() =>
      new Secp256r1Service().sign(generateTestKey('secp256k1'), 'msg'),
    ).toThrow(/secp256r1/u)
  })

  it.each(cases)(
    '$name accepts a PKCS#8-encoded key (not just SEC1)',
    ({ svc, name }) => {
      const namedCurve = name === 'secp256k1' ? 'secp256k1' : 'prime256v1'
      const { privateKey } = generateKeyPairSync('ec', {
        namedCurve,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'der' },
      })
      expect(() => svc.sign(privateKey, 'msg')).not.toThrow()
    },
  )
})

describe('Ed25519 signer', () => {
  const svc = new Ed25519Service()
  const key = generateTestKey('ed25519')

  it('rejects a non-string message', () => {
    expect(() => svc.sign(key, 123 as unknown as string)).toThrow(
      CustodyAuthError,
    )
  })

  it('rejects a non-PKCS#8 key', () => {
    expect(() => svc.sign(generateTestKey('secp256k1'), 'msg')).toThrow(
      /PEM-encoded/u,
    )
  })

  it('SHA-256-hashes JSON object messages before signing', () => {
    // A serialized object and a near-identical bare token must differ, because
    // the object path hashes first while the token path signs the bytes.
    // The trailing space on the token form makes it fail the object check.
    const asObject = svc.sign(key, JSON.stringify({ num: 1 }))
    const asToken = svc.sign(key, '{"num":1} ')
    expect(asObject).not.toBe(asToken)
  })

  it('DER-wraps signatures whose r or s has a high first byte without corruption', () => {
    for (
      let iteration = 0;
      iteration < HIGH_BIT_TEST_ITERATIONS;
      iteration += 1
    ) {
      const message = `msg-${iteration}`
      const decoded = decodeDerToRaw(svc.sign(key, message))
      const raw = nodeSign(null, Buffer.from(message), key)
      expect(decoded.equals(raw)).toBe(true)
    }
  })
})

describe('Ed25519 signature wrapping', () => {
  /**
   * A 32-byte half that starts with the given bytes and is 0x11 after them.
   *
   * @param leading - The first bytes, as hex.
   * @returns The half, as hex.
   */
  function halfStarting(leading: string): string {
    return leading + '11'.repeat(32 - leading.length / 2)
  }

  /**
   * Wrap a raw signature made of two halves.
   *
   * @param rHex - The first half, as hex.
   * @param sHex - The second half, as hex.
   * @returns The DER encoding, as hex.
   */
  function wrap(rHex: string, sHex: string): string {
    const raw = Buffer.from(rHex + sHex, 'hex')
    return Buffer.from(encodeEd25519Signature(raw), 'base64').toString('hex')
  }

  const PLAIN = halfStarting('11')
  const PLAIN_DER = `0220${PLAIN}`

  it('writes a half with no leading zero and no high bit as it is', () => {
    expect(wrap(PLAIN, PLAIN)).toBe(`3044${PLAIN_DER}${PLAIN_DER}`)
  })

  it('pads a half whose high bit is set', () => {
    const high = halfStarting('80')
    expect(wrap(high, PLAIN)).toBe(`30450221${`00${high}`}${PLAIN_DER}`)
    expect(wrap(PLAIN, high)).toBe(`3045${PLAIN_DER}0221${`00${high}`}`)
  })

  // Custody rejects a leading zero byte that is not that pad as a malformed
  // integer; about one signature in 256 has one.
  it.each([
    { name: 'one zero byte', half: halfStarting('004c'), seq: '43', int: '1f' },
    {
      name: 'two zero bytes',
      half: halfStarting('00007f'),
      seq: '42',
      int: '1e',
    },
  ])('drops $name from the front of either half', ({ half, seq, int }) => {
    const shortest = `02${int}${half.replace(/^(?:00)+/u, '')}`
    expect(wrap(half, PLAIN)).toBe(`30${seq}${shortest}${PLAIN_DER}`)
    expect(wrap(PLAIN, half)).toBe(`30${seq}${PLAIN_DER}${shortest}`)
  })

  it('keeps the zero byte a high bit after it still needs', () => {
    const half = halfStarting('0080')
    expect(wrap(half, PLAIN)).toBe(`30440220${half}${PLAIN_DER}`)
    const twoZeros = halfStarting('000080')
    expect(wrap(twoZeros, PLAIN)).toBe(
      `3043021f${twoZeros.slice(2)}${PLAIN_DER}`,
    )
  })

  it('writes a half that is all zeros as a single zero byte', () => {
    expect(wrap('00'.repeat(32), PLAIN)).toBe(`3025020100${PLAIN_DER}`)
  })

  it('gives a strict DER reader back the signature it was given', () => {
    const halves = [
      PLAIN,
      halfStarting('80'),
      halfStarting('ff'),
      halfStarting('004c'),
      halfStarting('0080'),
      halfStarting('00007f'),
      halfStarting('000080'),
      '00'.repeat(32),
    ]
    for (const rHex of halves) {
      for (const sHex of halves) {
        const raw = Buffer.from(rHex + sHex, 'hex')
        expect(decodeDerToRaw(encodeEd25519Signature(raw)).equals(raw)).toBe(
          true,
        )
      }
    }
  })
})

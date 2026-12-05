import {afterEach, describe, expect, it} from 'vitest'
import {encodeCp1, hashK1} from '@lnurlcash/kit-next'
import {hexToBytes} from '@noble/hashes/utils.js'
import {fakeBolt11} from '../src/backends/fake-bolt11.ts'
import {freshK1, startMint, type TestMint, noteIdOf, certifiesNote} from './helpers.ts'

let active: TestMint | null = null
const start: typeof startMint = async (...args) => {
  active = await startMint(...args)
  return active
}
afterEach(async () => {
  await active?.moneyer.close()
  active = null
})

type Body = Record<string, unknown> & {c?: string[]; lnurlcash?: {c?: string; mintPubkey?: string}}

const call = async (mint: TestMint, path: string, params: Array<[string, string]>): Promise<Body> => {
  const url = new URL(`${mint.moneyer.url}${path}`)
  for (const [name, value] of params) url.searchParams.append(name, value)
  return (await (await fetch(url)).json()) as Body
}
const info = (mint: TestMint, params: Array<[string, string]>) => call(mint, '/w', params)
const callback = async (mint: TestMint, params: Array<[string, string]>): Promise<Body> => {
  if (params.some(([key]) => key === 'pr')) return call(mint, '/w/cb', params)
  const response = await fetch(`${mint.moneyer.url}/w/cb`, {method: 'POST', body: new URLSearchParams(params)})
  return await response.json() as Body
}

const creditNote = (mint: TestMint, amountMsat: number): string => {
  const k1 = freshK1()
  mint.moneyer.store.creditNote(noteIdOf(k1), amountMsat)
  return k1
}

const worth = async (mint: TestMint, k1: string): Promise<unknown> =>
  (await info(mint, [['k1', k1]])).maxWithdrawable

// A reason a wallet would read as a statement about the note itself.
const NOTE_STATE = /spent|unknown|not found|^pending$/i

// Shaped like a Part 2 `cp1` key, but its checksum is wrong, so it names
// nothing. Real cp1 keys are covered in part2-notes.test.ts.
const CP1 = `cp1${'q'.repeat(58)}`

describe('the informational GET by p', () => {
  it('looks a note up by p exactly as by h', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 42_000)
    const byP = await info(mint, [['p', hashK1(k1)]])
    expect(byP.maxWithdrawable).toBe(42_000)
    expect(byP).not.toHaveProperty('k1')
    expect(byP.lnurlcash?.mintPubkey).toBe(mint.moneyer.signer.pubkey)
    expect(await info(mint, [['h', hashK1(k1)]])).toEqual(byP)
    expect(await info(mint, [['p', hashK1(k1).toUpperCase()]])).toEqual(byP)
  })

  it('answers unknown, spent and pending by p', async () => {
    const mint = await start()
    expect((await info(mint, [['p', hashK1(freshK1())]])).reason).toBe('unknown note')

    const spent = creditNote(mint, 21_000)
    expect((await callback(mint, [['k1', spent], ['p', hashK1(freshK1())]])).status).toBe('OK')
    expect((await info(mint, [['p', hashK1(spent)]])).maxWithdrawable).toBe(0)

    const melting = creditNote(mint, 21_000)
    const paymentHash = freshK1()
    mint.moneyer.store.markPending(
      noteIdOf(melting),
      paymentHash,
      fakeBolt11({amountMsat: 21_000, paymentHashHex: paymentHash}),
      21_000
    )
    expect((await info(mint, [['p', hashK1(melting)]])).maxWithdrawable).toBe(0)
  })

  it('takes p and h together only when they agree', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 42_000)
    const agreed = await info(mint, [['p', hashK1(k1)], ['h', hashK1(k1)]])
    expect(agreed.maxWithdrawable).toBe(42_000)

    const split = await info(mint, [['p', hashK1(k1)], ['h', hashK1(freshK1())]])
    expect(split.status).toBe('ERROR')
    expect(split.reason).not.toMatch(NOTE_STATE)
  })

  it('refuses p alongside k1, and a p that is not a 64-hex hash', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 42_000)
    expect((await info(mint, [['k1', k1], ['p', hashK1(k1)]])).reason).toBe('Specify either k1 or p.')
    expect((await info(mint, [['p', CP1]])).reason).toBe('Invalid note commitment.')
    expect((await info(mint, [['p', '']])).reason).toBe('Invalid note commitment.')
  })
})

describe('the form-encoded swap callback', () => {
  it('rotates to one output', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    const fresh = freshK1()
    const body = await callback(mint, [['k1', k1], ['p', hashK1(fresh)]])
    expect(body.status).toBe('OK')
    expect(certifiesNote(fresh, 21_000, body.c![0]!, mint.moneyer.signer.pubkey)).toBe(true)
    expect(await worth(mint, fresh)).toBe(21_000)
    expect(await worth(mint, k1)).toBe(0)
  })

  it('splits to two outputs', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    const keep = freshK1()
    const change = freshK1()
    const body = await callback(mint, [
      ['k1', k1],
      ['amount', '5000'],
      ['p', hashK1(keep)],
      ['p', hashK1(change)]
    ])
    expect(body.status).toBe('OK')
    expect(certifiesNote(keep, 5_000, body.c![0]!, mint.moneyer.signer.pubkey)).toBe(true)
    expect(certifiesNote(change, 16_000, body.c![1]!, mint.moneyer.signer.pubkey)).toBe(true)
    expect(await worth(mint, keep)).toBe(5_000)
    expect(await worth(mint, change)).toBe(16_000)
  })

  it('accepts several ordered outputs, with the last one receiving the change', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    const first = freshK1()
    const second = freshK1()
    const change = freshK1()
    const result = await callback(mint, [
      ['k1', k1], ['p', hashK1(first)], ['p', hashK1(second)], ['p', hashK1(change)],
      ['amount', '4000'], ['amount', '6000']
    ])
    expect(result.status).toBe('OK')
    expect(result.c).toHaveLength(3)
    expect(await worth(mint, first)).toBe(4_000)
    expect(await worth(mint, second)).toBe(6_000)
    expect(await worth(mint, change)).toBe(11_000)
  })

  it('refuses swaps by GET and melts by POST, leaving the note available', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    expect((await call(mint, '/w/cb', [['k1', k1], ['p', hashK1(freshK1())]])).status).toBe('ERROR')
    const pr = fakeBolt11({amountMsat: 21_000, paymentHashHex: freshK1()})
    const response = await fetch(`${mint.moneyer.url}/w/cb`, {method: 'POST', body: new URLSearchParams({k1, pr})})
    expect(await response.json()).toMatchObject({status: 'ERROR'})
    expect(await worth(mint, k1)).toBe(21_000)
  })

  it('refuses a missing or malformed output, and burns nothing', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    const twin = hashK1(freshK1())

    expect((await callback(mint, [['k1', k1]])).reason).toBe('Invalid swap parameters.')
    expect((await callback(mint, [['k1', k1], ['p', CP1]])).reason).toBe('Invalid swap parameters.')
    expect((await callback(mint, [['k1', k1], ['h', CP1]])).reason).toBe('Invalid swap parameters.')
    expect(
      (await callback(mint, [['k1', k1], ['amount', '5000'], ['p', hashK1(freshK1())]])).reason
    ).toBe('Invalid swap parameters.')
    expect(
      (await callback(mint, [['k1', k1], ['amount', '5000'], ['p', hashK1(freshK1())], ['p', CP1]])).reason
    ).toBe('Invalid swap parameters.')
    expect(
      (await callback(mint, [['k1', k1], ['amount', '5000'], ['p', twin], ['p', twin]])).reason
    ).toBe('Duplicate output.')

    expect(await worth(mint, k1)).toBe(21_000)
  })

  it('answers a split retried under the other spelling as a replay', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    const keep = freshK1()
    const change = freshK1()
    const first = await callback(mint, [['k1', k1], ['amount', '5000'], ['p', hashK1(keep)], ['p', hashK1(change)]])
    expect(first.status).toBe('OK')
    const alternative = [keep, change].map(secret => encodeCp1(hexToBytes(noteIdOf(secret))))
    const again = await callback(mint, [['k1', k1], ['p', alternative[0]!], ['amount', '5000'], ['p', alternative[1]!]])
    expect(again).toEqual(first)
    // A read each time: still two notes, still the original total.
    expect(mint.moneyer.store.liabilities().outstandingNotes).toBe(2)
    expect(mint.moneyer.store.liabilities().outstandingMsat).toBe(21_000)
  })

  it('answers a rotate retried by output key as a replay', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    const fresh = freshK1()
    const first = await callback(mint, [['k1', k1], ['p', hashK1(fresh)]])
    expect(first.status).toBe('OK')
    expect(await callback(mint, [['k1', k1], ['p', encodeCp1(hexToBytes(noteIdOf(fresh)))]])).toEqual(first)
  })

  it('still refuses a burned k1 that names a different output under the new spelling', async () => {
    const mint = await start()
    const k1 = creditNote(mint, 21_000)
    expect((await callback(mint, [['k1', k1], ['p', hashK1(freshK1())]])).status).toBe('OK')
    expect((await callback(mint, [['k1', k1], ['p', hashK1(freshK1())]])).reason).toBe(
      'already in use'
    )
  })
})

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { GRAPHQL_POST } from '@payloadcms/next/routes'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { getSponsors, optOut, optOutToken, safeHttpUrl, sponsorsPlugin, upsertListing, validateHttpUrl } from '../src/index.js'

// The sponsor's `website`: only http and https web addresses are stored or read back, through every way in.
let payload: Payload
let mongo: MongoMemoryReplSet
let config: Awaited<ReturnType<typeof buildConfig>>
let adminToken: string
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const UNSAFE = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'data:text/html,<p>made-up</p>',
  'DATA:text/html;base64,aGk=',
  'vbscript:msgbox(1)',
  '//elsewhere.example',
  '  \tjavascript:alert(1)',
  '\u0001javascript:alert(1)',
  '\u0000https://example.org',
  'https://exa\u0007mple.org',
  // The URL parser drops tabs and newlines, so these would otherwise pass as https://example.org.
  'https://exa\tmple.org',
  'https://example.org/\njavascript:',
  'https://user:pass@elsewhere.example',
  'https://user@elsewhere.example',
  'https://@elsewhere.example',
  'https://example.org@elsewhere.example/',
  'ftp://example.org/file',
  'https:example.org',
  'https:///example.org',
  'https:\\\\example.org',
  'https://\\elsewhere.example',
  'https://exa mple.org',
  'example.org',
  '/relative/path',
]

const rest = async (method: string, path: string, body?: unknown, token = adminToken) => {
  const headers = new Headers({ Authorization: `JWT ${token}` })
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  const res = await handleEndpoints({ config, request: new Request(`https://example.org/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }) })
  return { status: res.status, body: (await res.json()) as Doc }
}
const gql = async (query: string, variables: Doc = {}) => {
  const request = new Request('https://example.org/api/graphql', {
    method: 'POST',
    headers: { Authorization: `JWT ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  return (await (await GRAPHQL_POST(Promise.resolve(config))(request)).json()) as { data?: Doc; errors?: { message: string }[] }
}
const count = async () => (await payload.count({ collection: 'sponsors' as never })).totalDocs
const websiteOf = async (id: string) => ((await payload.findByID({ collection: 'sponsors' as never, id, depth: 0 })) as Doc).website
/** Stored straight to the database, skipping Payload's validation: how a value written before this check looks. */
const storeRaw = (id: string, website: string) => payload.db.updateOne({ collection: 'sponsors', id, data: { website } } as never)

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    serverURL: 'https://example.org',
    typescript: { autoGenerate: false },
    editor: lexicalEditor(),
    db: mongooseAdapter({ url: mongo.getUri('website'), ensureIndexes: true }),
    collections: [
      { slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }] },
      { slug: 'media', upload: true, fields: [] },
    ],
    admin: { user: 'users' },
    plugins: [sponsorsPlugin({ canManage: ({ req }) => (req.user as { role?: string } | null)?.role === 'admin', sendEmail: async () => undefined })],
  })
  payload = await getPayload({ config })
  await payload.create({ collection: 'users', data: { email: 'admin@example.org', password: 'long-made-up-password', role: 'admin' } as never })
  adminToken = (await payload.login({ collection: 'users', data: { email: 'admin@example.org', password: 'long-made-up-password' } })).token!
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('safeHttpUrl', () => {
  it('keeps plain http and https addresses, in any case, trimmed', () => {
    expect(safeHttpUrl('https://example.org/sponsor?a=1#b')).toBe('https://example.org/sponsor?a=1#b')
    expect(safeHttpUrl('http://example.org')).toBe('http://example.org')
    expect(safeHttpUrl('HTTPS://Example.org/Path')).toBe('HTTPS://Example.org/Path')
    expect(safeHttpUrl('  https://example.org/ \n')).toBe('https://example.org/')
    expect(safeHttpUrl('https://example.org:8443/a@b')).toBe('https://example.org:8443/a@b')
    expect(validateHttpUrl('')).toBe(true)
    expect(validateHttpUrl(null)).toBe(true)
    expect(validateHttpUrl(undefined)).toBe(true)
    // Whitespace only is empty, as the field trims it.
    expect(validateHttpUrl('  \t ')).toBe(true)
  })

  it.each(UNSAFE)('refuses %j', (value) => {
    expect(safeHttpUrl(value)).toBeNull()
    expect(validateHttpUrl(value)).toMatch(/https:\/\//)
  })

  it('refuses anything that is not a string', () => {
    for (const v of [42, {}, ['https://example.org'], true]) expect(safeHttpUrl(v)).toBeNull()
  })
})

describe('writing a website', () => {
  it('checks the field in the admin form too, with the same validate', () => {
    const fields = (payload.collections.sponsors!.config.fields as Doc[]).flatMap((f) => (f.fields ? f.fields : [f])).filter((f: Doc) => f.name === 'website')
    expect(fields).toHaveLength(1)
    expect(fields[0].validate).toBe(validateHttpUrl)
  })

  it('refuses an unsafe website even where an admin condition hides the field and Payload skips validate', async () => {
    const hidden = payload.collections.sponsors!.config.fields as Doc[]
    const row = hidden.find((f) => f.type === 'row' && f.fields.some((x: Doc) => x.name === 'website'))!
    const field = row.fields.find((x: Doc) => x.name === 'website')
    const before = field.admin.condition
    field.admin.condition = () => false
    try {
      await expect(payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Hidden', website: 'javascript:alert(1)' } as never })).rejects.toThrow(/website/i)
    } finally {
      field.admin.condition = before
    }
  })

  it('stores a normal https address through the Local API, REST and GraphQL, trimmed', async () => {
    const local = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Local', website: ' https://local.example.org/ ' } as never })) as Doc
    expect(await websiteOf(local.id)).toBe('https://local.example.org/')
    // Stored trimmed, not only read back trimmed.
    const raw = (await payload.db.findOne({ collection: 'sponsors', where: { id: { equals: local.id } } })) as Doc
    expect(raw.website).toBe('https://local.example.org/')
    const r = await rest('POST', '/sponsors', { name: 'Made-up Rest', website: 'HTTPS://Rest.Example.org' })
    expect(r.status).toBe(201)
    expect(await websiteOf(r.body.doc.id)).toBe('HTTPS://Rest.Example.org')
    const g = await gql('mutation($w: String) { createSponsor(data: { name: "Made-up Graph", website: $w }) { id website } }', { w: 'http://graph.example.org' })
    expect(g.errors).toBeUndefined()
    expect(g.data?.createSponsor.website).toBe('http://graph.example.org')
  })

  it.each(UNSAFE)('refuses %j on create and update through the Local API, with nothing written', async (website) => {
    const before = await count()
    await expect(payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Refused', website } as never })).rejects.toThrow(/website/i)
    expect(await count()).toBe(before)
    const doc = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Kept', website: 'https://kept.example.org' } as never })) as Doc
    await expect(payload.update({ collection: 'sponsors' as never, id: doc.id, data: { website } as never })).rejects.toThrow(/website/i)
    expect(await websiteOf(doc.id)).toBe('https://kept.example.org')
    await payload.delete({ collection: 'sponsors' as never, id: doc.id })
  })

  it('refuses a bulk update through the Local API and changes no row', async () => {
    const a = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Bulk A', website: 'https://a.example.org', attribution: 'bulk' } as never })) as Doc
    const b = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Bulk B', attribution: 'bulk' } as never })) as Doc
    const res = await payload.update({ collection: 'sponsors' as never, where: { attribution: { equals: 'bulk' } }, data: { website: 'javascript:alert(1)' } as never })
    expect(res.docs).toHaveLength(0)
    expect(res.errors).toHaveLength(2)
    expect(await websiteOf(a.id)).toBe('https://a.example.org')
    expect(await websiteOf(b.id)).toBeFalsy()
  })

  it('refuses REST create, update and bulk update with 400, writing nothing', async () => {
    const before = await count()
    for (const website of ['javascript:alert(1)', '//elsewhere.example', 'https://user:pass@elsewhere.example', ' \u0001data:text/html,hi']) {
      expect((await rest('POST', '/sponsors', { name: 'Made-up Rest Refused', website })).status).toBe(400)
    }
    expect(await count()).toBe(before)
    const doc = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Rest Kept', website: 'https://rest.example.org', attribution: 'rest-bulk' } as never })) as Doc
    expect((await rest('PATCH', `/sponsors/${doc.id}`, { website: 'vbscript:msgbox(1)' })).status).toBe(400)
    const bulk = await rest('PATCH', `/sponsors?where[attribution][equals]=rest-bulk`, { website: 'JAVASCRIPT:alert(1)' })
    expect(bulk.status).toBe(400)
    expect(await websiteOf(doc.id)).toBe('https://rest.example.org')
  })

  it('refuses GraphQL create and update, writing nothing', async () => {
    const before = await count()
    const made = await gql('mutation($w: String) { createSponsor(data: { name: "Made-up Graph Refused", website: $w }) { id } }', { w: 'javascript:alert(1)' })
    expect(made.errors?.[0]?.message).toMatch(/website/i)
    expect(await count()).toBe(before)
    const doc = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Graph Kept', website: 'https://graph-kept.example.org' } as never })) as Doc
    const upd = await gql('mutation($id: String!, $w: String) { updateSponsor(id: $id, data: { website: $w }) { id } }', { id: doc.id, w: '//elsewhere.example' })
    expect(upd.errors?.[0]?.message).toMatch(/website/i)
    expect(await websiteOf(doc.id)).toBe('https://graph-kept.example.org')
  })

  it('refuses a listing from another plugin with an unsafe website, before writing anything', async () => {
    const before = await count()
    await expect(upsertListing(payload, { source: 'made-up-members', externalRef: 'm-1', name: 'Made-up Member', website: 'javascript:alert(1)' })).rejects.toThrow(/https:\/\//)
    await expect(upsertListing(payload, { source: 'made-up-members', externalRef: 'm-1', name: 'Made-up Member', data: { website: 'https://user:pass@elsewhere.example' } })).rejects.toThrow(/https:\/\//)
    expect(await count()).toBe(before)
    const id = await upsertListing(payload, { source: 'made-up-members', externalRef: 'm-1', name: 'Made-up Member', website: 'https://member.example.org' })
    expect(await websiteOf(id)).toBe('https://member.example.org')
    await expect(upsertListing(payload, { source: 'made-up-members', externalRef: 'm-1', name: 'Made-up Member', website: '//elsewhere.example' })).rejects.toThrow(/https:\/\//)
    expect(await websiteOf(id)).toBe('https://member.example.org')
  })
})

describe('reading a website stored before the check', () => {
  it('reads an unsafe stored value as null everywhere, and keeps a safe one', async () => {
    const bad = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Old', listed: true } as never })) as Doc
    const good = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Good', listed: true, website: 'https://good.example.org' } as never })) as Doc
    await storeRaw(bad.id, 'javascript:alert(1)')
    expect(await websiteOf(bad.id)).toBeNull()
    expect(await websiteOf(good.id)).toBe('https://good.example.org')
    // REST, signed in and as a visitor.
    expect((await rest('GET', `/sponsors/${bad.id}`)).body.website).toBeNull()
    const pub = await handleEndpoints({ config, request: new Request(`https://example.org/api/sponsors?where[name][equals]=Made-up%20Old`) })
    expect(JSON.stringify(await pub.json())).not.toContain('javascript')
    // GraphQL.
    const g = await gql('query($id: String!) { Sponsor(id: $id) { website } }', { id: bad.id })
    expect(g.data?.Sponsor.website).toBeNull()
    // The public list.
    const listed = (await getSponsors(payload)).flatMap((grp) => grp.sponsors) as Doc[]
    expect(listed.find((s) => s.id === bad.id)?.website).toBeNull()
    expect(listed.find((s) => s.id === good.id)?.website).toBe('https://good.example.org')
  })

  it('still lets an opt-out through on a sponsor holding an unsafe old value', async () => {
    const doc = (await payload.create({ collection: 'sponsors' as never, data: { name: 'Made-up Opt', contacts: [{ email: 'opt@example.org' }] } as never })) as Doc
    await storeRaw(doc.id, 'data:text/html,hi')
    expect(await optOut(payload, optOutToken(payload, doc.id, 'opt@example.org'))).toBe(true)
    const after = (await payload.findByID({ collection: 'sponsors' as never, id: doc.id, depth: 0 })) as Doc
    expect(after.contacts[0].optedOut).toBe(true)
    expect(after.website).toBeNull()
    // The save wrote null over the old value.
    const raw = (await payload.db.findOne({ collection: 'sponsors', where: { id: { equals: doc.id } } })) as Doc
    expect(raw.website ?? null).toBeNull()
  })
})

describe('safeHttpUrl refuses backslashes and invisible characters', () => {
  // Before the fix, the refused table fails where the check returns the address instead of null.
  const refused: Array<[string, string]> = [
    ['backslash in the path', 'https://site.example/a\\b'],
    ['backslash in the query', 'https://site.example/?q=a\\b'],
    ['backslash in the fragment', 'https://site.example/#a\\b'],
    ['backslash in the authority', 'https://site.example\\@other.example'],
    ['backslash right after the scheme', 'https://\\site.example'],
    ...['202A', '202B', '202C', '202D', '202E', '2066', '2067', '2068', '2069', '200B', '200C', '200D', '2060', '00AD', '034F', '061C', '180E', 'E0061', 'E0000', 'FEFF'].map(
      (cp): [string, string] => [`U+${cp}`, `https://site.example/a${String.fromCodePoint(parseInt(cp, 16))}b`],
    ),
    ['BOM before the scheme', '﻿https://site.example'],
    // Host-only rules (security review, 2026-12-11): a browser and another parser read these as different hosts.
    ...['FE0F', '3164', 'E0100', '180B', '115F', 'FFA0', '17B4', '2800', '0338'].map(
      (cp): [string, string] => [`U+${cp} in the host`, `https://evil${String.fromCodePoint(parseInt(cp, 16))}.example`],
    ),
    ...['\uFF1B', '\uFE54', '\u037E', '\uFF07', '\uFF02', '\uFF40', '\uFF5B', '\uFF5D', '\u29F5', '\u2216', '\u2571', '\u29F8'].map(
      (c): [string, string] => [`U+${c.codePointAt(0)!.toString(16).toUpperCase()} in the host`, `https://good.example${c}evil.example`],
    ),
    ...['%2E', '%E3%80%82', '%E2%80%8B', '%C2%AD', '%65', ';', "'", '{', '`', '。', '．', '｡', '∕', '⁄'].map(
      (piece): [string, string] => [`${JSON.stringify(piece)} in the host`, `https://good.example${piece}evil.example`],
    ),
  ]
  it.each(refused)('refuses %s', (_label, value) => {
    expect(safeHttpUrl(value)).toBeNull()
  })

  it.each([
    ['an internationalized host', 'https://café.example'],
    ['an accented letter in the path', 'https://site.example/café'],
    ['an emoji in the query', 'https://site.example/?q=🦎'],
    ['a percent-encoded backslash', 'https://site.example/a%5Cb'],
    ['percent-encoding and a semicolon outside the host', 'https://site.example/a%20b;c?q=%65#x'],
    ['a port and a hyphenated host', 'https://my-site.example:8443/path'],
    ['a fullwidth Latin host', 'https://\uFF45\uFF58\uFF41\uFF4D\uFF50\uFF4C\uFF45.org/path'],
    ['an IPv6 literal with a port', 'http://[::1]:8080/'],
    ['an ordinary query and fragment', 'https://site.example/a?q=1#details'],
  ])('keeps %s as typed', (_label, value) => {
    expect(safeHttpUrl(value)).toBe(value)
  })
})

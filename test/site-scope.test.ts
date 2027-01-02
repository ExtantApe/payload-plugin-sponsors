import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Access, type CollectionConfig, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { archiveEndpoint, recipientsEndpoint, recoverEndpoint, sendEndpoint } from '../src/endpoints.js'
import { sponsorsPlugin } from '../src/index.js'

/**
 * A host with several sites in one Payload, set up the way a multi-tenant plugin does it:
 * a `site` field on the plugin's collections (through `overrides`) and collection access
 * narrowed to the signed-in user's own site. `canManage` is a plain role check, so it
 * can't tell sites apart; the endpoints must still keep each manager to their own site.
 * Made-up sites, sponsors and addresses only.
 */
let payload: Payload
let mongo: MongoMemoryReplSet
const mail: string[] = []
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const lexical = (text: string) => ({ root: { type: 'root', version: 1, children: [{ type: 'paragraph', version: 1, children: [{ type: 'text', text, version: 1, format: 0 }] }] } })

/** Narrows a collection's access to the user's own site, as a multi-tenant plugin does. */
const ownSite = (c: CollectionConfig): CollectionConfig => {
  const narrow =
    (rule: Access | undefined): Access =>
    async (args) => {
      const base = rule ? await rule(args) : true
      const site = (args.req.user as { site?: string } | null)?.site
      if (base === false || !site) return base
      const scope = { site: { equals: site } }
      return base === true ? scope : { and: [base, scope] }
    }
  return {
    ...c,
    fields: [...c.fields, { name: 'site', type: 'text', index: true }],
    access: { ...c.access, read: narrow(c.access?.read), update: narrow(c.access?.update), delete: narrow(c.access?.delete) },
  }
}

let managerA: Doc
let managerB: Doc
let sponsorA: Doc
let sponsorB: Doc
let updateA: Doc
let updateB: Doc

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      serverURL: 'https://example.org',
      typescript: { autoGenerate: false },
      editor: lexicalEditor(),
      db: mongooseAdapter({ url: mongo.getUri('sponsors-sites'), ensureIndexes: true }),
      collections: [
        { slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'site', type: 'text' }] },
        { slug: 'media', upload: true, fields: [] },
      ],
      admin: { user: 'users' },
      plugins: [
        sponsorsPlugin({
          canManage: ({ req }) => (req.user as { role?: string } | null)?.role === 'admin',
          sendEmail: async ({ to }) => void mail.push(to),
          scopeField: 'site',
          overrides: { sponsors: ownSite, updates: ownSite },
        }),
      ],
    }),
  })
  const user = (email: string, site: string) => payload.create({ collection: 'users', data: { email, password: 'made-up-password-long', role: 'admin', site } as never }) as Promise<Doc>
  managerA = await user('manager-a@example.org', 'site-a')
  managerB = await user('manager-b@example.org', 'site-b')
  const sponsor = (name: string, site: string, email: string) =>
    payload.create({ collection: 'sponsors' as never, data: { name, site, listed: true, contacts: [{ email }] } as never }) as Promise<Doc>
  sponsorA = await sponsor('Site A Sponsor', 'site-a', 'contact@a.example')
  sponsorB = await sponsor('Site B Sponsor', 'site-b', 'contact@b.example')
  const update = (subject: string, site: string, sponsorId: unknown) =>
    payload.create({ collection: 'sponsor-updates' as never, data: { subject, site, body: lexical('Hello'), recipients: { sponsors: [sponsorId] } } as never }) as Promise<Doc>
  updateA = await update('Site A news', 'site-a', sponsorA.id)
  updateB = await update('Site B news', 'site-b', sponsorB.id)
}, 120_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

const call = (endpoint: { handler: unknown }, user: Doc, id: unknown, body: Doc = {}) =>
  (endpoint.handler as (r: unknown) => Promise<Response>)({ user: { ...user, collection: 'users' }, payload, routeParams: { id: String(id) }, json: async () => body })
const saved = async (slug: string, id: unknown) => (await payload.findByID({ collection: slug as never, id: id as string, depth: 0 })) as Doc

describe('site scope on the endpoints (2027-01-01)', () => {
  it("refuses a manager another site's update or sponsor (404), sending and changing nothing", async () => {
    mail.length = 0
    for (const [endpoint, id] of [
      [recipientsEndpoint, updateB.id],
      [sendEndpoint, updateB.id],
      [recoverEndpoint, updateB.id],
      [archiveEndpoint, sponsorB.id],
    ] as const) {
      await expect(call(endpoint, managerA, id, { archived: true }), endpoint.path).rejects.toMatchObject({ status: 404 })
    }
    expect(mail).toEqual([])
    expect((await saved('sponsor-updates', updateB.id)).status).toBe('draft')
    expect((await saved('sponsors', sponsorB.id)).archivedAt).toBeFalsy()
  })

  it("lets a manager use every endpoint on their own site's update and sponsor", async () => {
    mail.length = 0
    expect(await (await call(recipientsEndpoint, managerA, updateA.id)).json()).toMatchObject({ sponsors: 1, contacts: 1, status: 'draft' })
    // Reaching recovery's own check (409: not sending) shows the scope let it through.
    await expect(call(recoverEndpoint, managerA, updateA.id)).rejects.toMatchObject({ status: 409 })
    expect(await (await call(sendEndpoint, managerA, updateA.id)).json()).toMatchObject({ status: 'sent', sent: 1 })
    expect(mail).toEqual(['contact@a.example'])
    expect((await call(archiveEndpoint, managerA, sponsorA.id, { archived: true })).status).toBe(200)
    expect((await saved('sponsors', sponsorA.id)).archivedAt).toBeTruthy()
    // Site B's manager reaches site B's own update.
    expect(await (await call(recipientsEndpoint, managerB, updateB.id)).json()).toMatchObject({ sponsors: 1, contacts: 1 })
  })

  it('answers an id that does not exist with 404', async () => {
    for (const endpoint of [recipientsEndpoint, sendEndpoint, recoverEndpoint, archiveEndpoint]) {
      await expect(call(endpoint, managerA, '000000000000000000000000', { archived: true }), endpoint.path).rejects.toMatchObject({ status: 404 })
    }
  })
})

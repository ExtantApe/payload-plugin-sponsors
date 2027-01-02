import { APIError, type Endpoint, type PayloadRequest, type Where } from 'payload'

import { isManager } from './access.js'
import { deliveryKey, isStuck, optOut, recipientsOf, recoverSend, sendUpdate, setArchived, sponsorsOf } from './api.js'

/** Managers only, and only an exact `true` from `canManage` counts (a truthy value or an error is a no). */
const allowed = async (req: PayloadRequest) => {
  if (!req.user) throw new APIError('Sign in first.', 401, undefined, true)
  if (!(await isManager(sponsorsOf(req.payload), req))) throw new APIError('Not allowed.', 403, undefined, true)
}

const notFound = () => new APIError('Not found.', 404, undefined, true)

/**
 * The target document, read as the caller: the collection's own read access applies, including
 * any narrowing the host adds (a multi-tenant plugin keeping each user to their own site). A
 * document the caller can't read answers 404, the same as one that doesn't exist.
 */
const readAsCaller = async (req: PayloadRequest, collection: string) => {
  const doc = await req.payload.findByID({ collection: collection as never, id: String(req.routeParams?.id), depth: 0, overrideAccess: false, user: req.user, req, disableErrors: true })
  if (!doc) throw notFound()
  return doc
}

/**
 * For endpoints that change the document: the collection's own update access must allow this
 * document. Exactly `true` allows any document; a query allows the documents it matches; anything
 * else, a thrown error included, allows none. A document the caller can't update answers 404, the
 * same as one that doesn't exist. Single-site installs pass as before, since a manager's update
 * access is `true`.
 */
const mayUpdate = async (req: PayloadRequest, collection: string) => {
  const id = String(req.routeParams?.id)
  const rule = req.payload.collections[collection as never]?.config.access?.update
  let answer: unknown
  try {
    answer = rule ? await rule({ req, id } as never) : Boolean(req.user)
  } catch {
    answer = false
  }
  const scope = answer === true ? null : answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Where) : undefined
  if (scope === undefined) throw notFound()
  const { totalDocs } = await req.payload.count({ collection: collection as never, where: { and: [{ id: { equals: id } }, ...(scope ? [scope] : [])] }, overrideAccess: true, req })
  if (totalDocs !== 1) throw notFound()
}

/** GET /api/<updates>/:id/recipients: who an update would reach (for the confirm dialog). */
export const recipientsEndpoint: Endpoint = {
  path: '/:id/recipients',
  method: 'get',
  handler: async (req) => {
    await allowed(req)
    const o = sponsorsOf(req.payload)
    const update = await readAsCaller(req, o.updates)
    const sponsors = await recipientsOf(req.payload, update as never)
    // After a partly finished send, count only those still to reach.
    const saved = (update as { delivered?: unknown }).delivered
    const delivered = new Set(Array.isArray(saved) ? saved : [])
    const remaining = (s: (typeof sponsors)[number]) => (s.contacts ?? []).filter((c) => c.email && !c.optedOut && !delivered.has(deliveryKey(req.payload, String(s.id), c.email)))
    const contacts = sponsors.reduce((n, s) => n + remaining(s).length, 0)
    // `stuck`: still marked sending, but the send stopped (no progress for `staleSendMinutes`).
    return Response.json({ sponsors: sponsors.length, contacts, status: (update as { status?: string }).status ?? 'draft', stuck: isStuck(req.payload, update as never) })
  },
}

/** POST /api/<updates>/:id/send: send the update now. */
export const sendEndpoint: Endpoint = {
  path: '/:id/send',
  method: 'post',
  handler: async (req) => {
    await allowed(req)
    await mayUpdate(req, sponsorsOf(req.payload).updates)
    try {
      return Response.json(await sendUpdate(req.payload, String(req.routeParams?.id), req.user?.id))
    } catch (error) {
      throw new APIError((error as Error).message, 400, undefined, true)
    }
  },
}

/**
 * POST /api/<updates>/:id/recover: for a send that stopped mid-way (the update is stuck in
 * "sending"), mark it partly sent or failed from the recorded deliveries. Managers only.
 */
export const recoverEndpoint: Endpoint = {
  path: '/:id/recover',
  method: 'post',
  handler: async (req) => {
    await allowed(req)
    await mayUpdate(req, sponsorsOf(req.payload).updates)
    try {
      return Response.json(await recoverSend(req.payload, String(req.routeParams?.id)))
    } catch (error) {
      throw new APIError((error as Error).message, 409, undefined, true)
    }
  },
}

/** POST /api/<sponsors>/:id/archive { archived: boolean }: hide from (or return to) the public page. */
export const archiveEndpoint: Endpoint = {
  path: '/:id/archive',
  method: 'post',
  handler: async (req) => {
    await allowed(req)
    await mayUpdate(req, sponsorsOf(req.payload).sponsors)
    const body = (await req.json?.().catch(() => ({}))) as { archived?: boolean }
    await setArchived(req.payload, String(req.routeParams?.id), body?.archived !== false)
    return Response.json({ ok: true })
  },
}

/** GET /api/<sponsors>/opt-out?t=…: the link in every update; stops updates for that contact. */
export const optOutEndpoint: Endpoint = {
  path: '/opt-out',
  method: 'get',
  handler: async (req) => {
    const ok = await optOut(req.payload, String(req.searchParams?.get('t') ?? ''))
    const message = ok ? 'You won’t receive further sponsor updates at this address. Thank you for your support.' : 'This link isn’t valid. Reply to the last update and we’ll take you off the list.'
    return new Response(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sponsor updates</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><p>${message}</p></body>`,
      { status: ok ? 200 : 400, headers: { 'content-type': 'text/html; charset=utf-8' } },
    )
  },
}

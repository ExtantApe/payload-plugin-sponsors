# payload-plugin-sponsors

Sponsors for [Payload](https://payloadcms.com): a public sponsor list with optional tiers,
private contacts, and **sponsor updates written and sent from the admin**.

- **Sponsors**: name, logo, website, attribution line, summary, since, tier, and a
  “Show on the public page” switch. Ordered by drag and drop in the admin; new sponsors are
  placed alphabetically, so the default order is A–Z. **Contacts** (any number per sponsor) are visible
  to managers only, never in the public API.
- **Tiers** (optional): Founding, Gold… with color, description and perks, ordered by drag and drop.
- **Sponsor updates**: subject and rich-text body in the admin’s own editor; send to all
  current sponsors, chosen sponsors and/or whole tiers. "All current sponsors" means every
  sponsor that isn't archived, listed on the public page or not. The admin shows how many contacts
  it will reach and asks to confirm. Every contact gets their own email with a signed **opt-out link**;
  opted-out contacts and archived sponsors are skipped. Each update keeps a report (counts per
  sponsor, never addresses). A **Sent** update can’t be sent again. If two sends start at once, only one goes
  out and the other is refused.
- **When a send doesn't finish**: if a delivery fails or the send hits an error and saves its report,
  the update is marked **Partly sent** (or **Failed** if it has no recorded deliveries). Sending it again
  skips contacts whose delivery was recorded. The update remembers who
  had it as keyed hashes, not addresses.
- **When the server stops mid-send**: the update stays **Sending**. A send records each email
  as it goes and refreshes a timestamp before each one, so after 30 minutes with no progress
  (`staleSendMinutes`) the update's sidebar says "Sending stopped: recover it to finish", with a
  **Recover** button. No background job is involved; the check runs when the page loads.
  Recovering marks it **Partly sent**, or **Failed** if no deliveries were recorded. Sending it again
  skips recorded deliveries. A send that is still making progress can't be recovered, two
  recoveries at once give one winner, and a send that wakes up after being recovered stops
  before starting another email. An email already in progress can still go out. A contact can get
  the update twice if their first delivery goes out before the send stops and is never recorded.
- **Website links**: the website can be left blank. If it's set, it must start with `https://` or `http://` and can't hold a user
  name or password. Anything else is refused when it's saved, through the admin, REST, GraphQL,
  the Local API, bulk updates and `upsertListing()`. A value saved before this check that breaks
  the rule reads back as `null`, and the next save of that sponsor writes `null` over it. One
  exception: `payload.findDistinct` (Local API only) skips read hooks, so it returns such an old
  value as stored. The check doesn't strip zero-width or bidirectional characters and has no length
  limit. It's exported as `safeHttpUrl()` and `validateHttpUrl()` for your own fields.
- **Archive first**: archiving hides a sponsor from the public page and from updates while
  keeping their history; restore any time. Deleting stays available for mistakes.
- **Overview** at `/admin/sponsors`: logos by tier, add, archive/restore, email sponsors.
- **For membership plugins**: `upsertListing()` / `retireListing()` list members as sponsors
  (for example, a paid tier with a sponsor-wall perk) and remove them when they leave.

## On its own, and with others

**On its own.** Sponsors needs Payload's Lexical editor, an upload collection for logos (`media` by default) and working email (`payload.sendEmail`, or your own `sendEmail`). It doesn't import any other plugin.

**Needs.** Payload `^3.80.0`, `@payloadcms/next` `^3.80.0`, `@payloadcms/richtext-lexical` `^3.80.0`, `@payloadcms/ui` `^3.80.0` and React `>=19` as peer dependencies. No other EXTANT APE plugin is required.

**Works with:**

- **Membership** (`@extantape/payload-plugin-membership`): from Membership's `onStatusChange`, your site calls `upsertListing()` and `retireListing()`, so members of a tier marked "Members are listed as sponsors" show up here and leave when they cancel. Neither plugin imports the other.
- **Multi-tenant** (`@payloadcms/plugin-multi-tenant`): add the tenant field with `overrides` and set `scopeField`, and new sponsors are placed A–Z within their own site. The send, recover and archive endpoints need the collection's update access for that update or sponsor, and the recipients endpoint needs read access, each as the signed-in manager. Whatever site scope your access rules add applies, and a refusal answers 404.

**Color Theory.** No direct link. Its admin screens use Payload's `--theme-*` colors, so they follow Color Theory's admin colors when its `applyToAdmin` option is on.

**Family.** Sponsors is in the Patronage family, with Membership, Backing, Credits, Printify and Roadmap. Backing and Credits are named but not built yet, and the families are a working draft that may change.

## Install

```bash
npm install @extantape/payload-plugin-sponsors
```

```ts
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { buildConfig } from 'payload'
import { sponsorsPlugin } from '@extantape/payload-plugin-sponsors'

export default buildConfig({
  editor: lexicalEditor(),
  collections: [
    { slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }] },
    { slug: 'media', upload: true, fields: [] },
  ],
  plugins: [
    sponsorsPlugin({
      canManage: ({ req }) => !!req.user && 'role' in req.user && req.user.role === 'admin',
      replyTo: 'partners@example.org',
      // Optional: your email layout around the update.
      renderEmail: ({ html, text }) => ({ html: `<div>${html}</div>`, text }),
    }),
  ],
})
```

Show them on your site:

```ts
import { getPayload } from 'payload'
import { getSponsors } from '@extantape/payload-plugin-sponsors'
import config from './payload.config'

const payload = await getPayload({ config })
const groups = await getSponsors(payload) // [{ tier: { name, … } | null, sponsors: [...] }]
```

## Options

| Option | Default | |
|---|---|---|
| `slugs` | `sponsors`, `sponsor-tiers`, `sponsor-updates` | `tiers: false` turns tiers off |
| `uploads` | `media` | Collection for logos |
| `canManage` | signed-in users | Who manages sponsors, sees contacts and sends updates. Only `true` counts: see [Access](#access) |
| `canSend` | always | E.g. off in development. Only `true` allows a send |
| `sendEmail` | `payload.sendEmail` | Deliver one email |
| `renderEmail` | | Wrap the update in your layout |
| `replyTo` | | Reply-To on updates |
| `publicURL` | `serverURL` | Origin for opt-out links |
| `overrides` | | Adjust the generated collections (e.g. multi-tenant fields) |
| `adminView` | `true` | The `/admin/sponsors` overview and nav link |
| `scopeField` | | Field separating owners (e.g. `tenant`): new sponsors are placed A–Z among their own |
| `staleSendMinutes` | `30` | Minutes without progress before a send counts as stopped and can be recovered |

## Access

`canManage` decides everything a manager can do, and only an answer of exactly `true` counts.
Anything else is a no: `false`, `1`, `'yes'`, an object, or an error thrown or rejected. An error
doesn't escape as a 500; the request is refused. Nobody who isn't signed in is a manager, whatever
`canManage` says.

| Where | A manager | Anyone else |
|---|---|---|
| Sponsors | Reads all, creates, edits, deletes | Reads listed, non-archived sponsors only |
| Contacts (field) | Reads and writes | Never sees them |
| Tiers | Creates, edits, deletes | Reads |
| Sponsor updates | Reads and writes | Nothing |
| `recipients`, `send`, `archive`, `recover` endpoints | Allowed | 401 if not signed in, else 403 |
| `/admin/sponsors` and its nav link | Shown | "You don’t have access to sponsors.", no link |
| Opt-out link | Anyone with a valid signed link | |

Sponsors' read access is the one place that returns a query: a non-manager gets the plugin's own
public filter. What `canManage` returns is never passed to Payload, so an object that looks like a
query can't widen it. `canSend` follows the same rule: only `true` lets a send start, and anything
else, an error included, refuses it with "Sending sponsor updates is turned off here" (400).

`overrides` can change a collection's `access`; if you do, your rules replace these.

## Recovering a stopped send

From the update's sidebar, or `POST /api/sponsor-updates/:id/recover` (managers only: `canManage`
must return exactly `true`). In server code, `recoverSend(payload, id)` does the same without the
access check, and `isStuck(payload, update)` says whether an update can be recovered. Updates left
in **Sending** by 0.3.1 have no progress timestamp; they count from their last change instead.

## Upgrading from 0.1

Version 0.2.0 was briefly named `@extantape/payload-plugin-sponsor` (singular). If you used
that name, install `@extantape/payload-plugin-sponsors` instead; the exports are unchanged,
so only the import path changes.


0.2 replaces the numeric `order` fields with drag-and-drop ordering (Payload `orderable`, field
`_order`). Give existing sponsors and tiers an `_order` once (e.g. with `generateNKeysBetween` from
`payload/shared`, sponsors A–Z, tiers in their old order).

## License

MIT

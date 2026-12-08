# Changelog

## Unreleased

- Only allow http and https links in the website field. A sponsor's `website` must start with `https://` or `http://` (any case), with no user name or password, and is trimmed when saved. Anything else is refused on create and update through the admin, REST, GraphQL, the Local API, bulk updates and `upsertListing()`, and nothing is written. The field's `validate` gives the admin form its message, and a save hook refuses the same values where Payload skips `validate` (a field hidden by an admin condition, say). `upsertListing()` checks before it writes, also for a `website` passed in `data`. A value stored before this release that breaks the rule reads back as `null` everywhere, `getSponsors()` included, and doesn't block other changes to that sponsor, such as an opt-out. New exports: `safeHttpUrl()` and `validateHttpUrl()`.

Tested: 59 new tests in `test/website.test.ts`, 48 of them one per unsafe value (full suite 88 tests), on Payload 3.92 with an in-memory MongoDB and made-up sponsors. They cover `javascript:`, `data:` and `vbscript:` in mixed case, `//host`, leading whitespace and control characters, tabs and newlines inside an address, `https://user:pass@host` and other sign-in forms, other schemes and relative paths, each refused through the Local API (create, update and bulk update), REST (create, update and bulk update), GraphQL (create and update) and `upsertListing()`, with nothing changed; the same refusal with the field hidden by an admin condition; a normal https address saved through each; and an unsafe old value reading as `null` through the Local API, REST (signed in and as a visitor), GraphQL and `getSponsors()`. Typecheck, build and the leak check pass.
Not tested: the admin form's own error display in a browser, Postgres, and a host that replaces the field through `overrides`.

- Tests for the public read, `GET /api/sponsors`, through Payload's own REST handler against a real in-memory MongoDB: a visitor, a signed-in user who is not staff, and staff. Listed, current sponsors only for the first two, never contacts, unlisted or archived sponsors, however the query is written; staff see everything. Also checks that the exported `publicSponsors` filter is not changed by requests.
- No code change. A visitor's 500 on `GET /api/sponsors` could not be reproduced with the plugin alone (0.3.2 behaves the same on every query tried), so no fix is claimed. See the pull request.

Tested: full suite (29 tests), typecheck, build and the leak check, on Node 24. The new tests pass on the unchanged plugin.
Not tested: a host that wraps `read` with a multi-tenant plugin or its own request-time lookups, a real browser, and Atlas rather than the in-memory MongoDB.

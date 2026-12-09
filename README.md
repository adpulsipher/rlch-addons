# RLCH Addons

A mod site for RL Career Hub: every community addon, whether it runs in RLC Hub Addon Manager, what it
clashes with, a page per addon and per author, download counts, endorsements (Discord login), a modpack
builder with one-click download, and addon submissions. Live at https://rlch-manager.online

## How it's built

- `public/index.html`: the whole front end (served as static assets). Pages are `#mod-<id>`,
  `#author-<name>` and `#authors`.
- `src/worker.js`: the server.
  - `/api/zip/<source>` fetches an author's latest zip from GitHub for the in-browser pack builder.
  - `/auth/login`, `/auth/callback`, `/auth/logout`: Discord login (identify scope only).
  - `/api/stats`, `/api/stats/download`, `/api/endorse`, `/api/me`: counts, endorsements, who's logged in.
  - `/api/submissions...`: GitHub link submissions, Unverified until an admin verifies them.
  - `/api/catalog`, `/api/sync`: the synced addon.json data, and the admin "sync now".
- `wrangler.jsonc`: ties it together. The Worker name must match the Cloudflare dashboard name.
- Data lives in a D1 database bound as `DB`. Wrangler creates it on the first deploy and the Worker
  creates its tables on first use. If the build log says it couldn't create it, make one in Cloudflare
  (Storage & Databases > D1 > Create, name `rlch-addons-db`) and add `"database_id": "<its id>"` next
  to `"database_name"` in `wrangler.jsonc`.
- Addon files are never stored here. READMEs and version notes load from GitHub in the visitor's browser.

## Daily sync

A scheduled job (every 30 minutes, see `triggers` in `wrangler.jsonc`) syncs the source that was synced
longest ago, so every source is re-read several times a day. A sync downloads the source's latest zip (the
same one the pack builder uses), reads every `addon.json` in it and stores them in the `catalog` table.
The page then takes versions, game versions, careers, requirements and clashes from there.

- New addons in a listed repo appear on their own; addons the author removes drop off.
- Verifying a submission makes its repo a source and syncs it right away; unverifying removes it.
- A release with no `addon.json` at all counts as a failed sync and changes nothing (it retries in 2 hours).
- Admins can force it: "Sync addon data now" under the submissions.
- Outside tools (own launcher or app) have no addon.json; only their latest release tag is synced, for the
  version shown.

## Search and tags

The search box at the top matches what addons do: name, description, tags and the synced addon.json
description, with a few shorthands (`SYN` in `public/index.html`, e.g. rl → rocket league). Every word
must match; if nothing has them all, the closest matches show. Tags come from `TAGOF` for listed addons and
are guessed from the description (`TAGWORDS`) for addons that arrive through the sync; admins can change
any addon's tags in its Edit box. Tag lists live at `#tag-<name>`.

## Install in game (RLCH Pack Installer)

`installer/rlch-installer/` is a small hidden Addon Manager addon (also served as `public/rlch-installer.zip`).
Its `main.js` runs when the Addon Manager starts and listens on `127.0.0.1:47811` (this PC only). The site's
"Install in game" buttons send it the addons to install; it answers only rlch-manager.online, always shows a
confirm popup in the Addon Manager, downloads only through `/api/zip/<source>`, writes only addon folders
(with path checks) into the addons folder, then offers to restart. Works from any browser, Firefox and Zen
included. After changing `installer/rlch-installer/`, rebuild `public/rlch-installer.zip` (folder at the
zip's root) and bump its version.

## Published packs

Logged-in players publish their pack-builder pack with a title and description (`packs` table); anyone can
open `#pack-<id>`, see a clash check and install it, and logged-in players vote "Works for me" or "Has
problems" with an optional note (`pack_votes`, one per person). Authors and admins can edit or delete a pack.
`#packs` lists them, sorted by most "works".

## Admin edits

Things GitHub can't tell us (review status, careers for outside tools, a better description, a note) are
edited on the addon's own page: logged-in admins see an "Edit (admins only)" box. Edits are stored in the
`overrides` table, show for everyone right away, sit on top of the hand-written and synced data, and
"Undo my edits" removes them.
- Free-plan limits: each run handles one source, well under the 50-request and CPU limits.

## Setup (one time)

All of these go in the Worker: Settings > Variables and Secrets > Add, type **Secret** (secrets are kept
when you deploy; plain-text variables added in the dashboard can be wiped by a deploy).

1. **Discord login.** At https://discord.com/developers/applications create an application. Under
   OAuth2: copy the Client ID, reset and copy the Client Secret, and add the redirect
   `https://rlch-manager.online/auth/callback`. Add secrets `DISCORD_CLIENT_ID` and
   `DISCORD_CLIENT_SECRET`.
2. **Admins.** Secret `ADMIN_IDS`: your Discord user ID (Discord settings > Advanced > Developer Mode,
   then right-click your name > Copy User ID). Several admins: separate IDs with commas. Admins see
   Verify / Mark unverified / Recheck repo / Remove on every submission.
3. **Optional backup admin key.** Secret `ADMIN_KEY`, used at https://rlch-manager.online/#admin.
4. **Recommended: GitHub token.** Secret `GITHUB_TOKEN`, a fine-grained token with "Public repositories"
   read-only access and no extra permissions. Without it GitHub allows 60 lookups an hour from
   Cloudflare's shared addresses.

## Updating the list

- Addon data is the `A` array near the bottom of `public/index.html`.
- Most of it updates itself (see Daily sync). The hand-written `A` array in `public/index.html` only
  supplies descriptions and names for the addons that were listed at the start; synced data overrides
  their versions, requirements and clashes.
- `ORDER` is frozen: don't edit it. New addons get pack-code slots after it automatically, in the order the
  server first saw them (the `seq` column), so existing codes keep working.
- New repo you want listed without a submission: add it to `SOURCES` in `src/worker.js` with its `dev`,
  `status` and `label`, and the author's GitHub name to `AUTH` in `public/index.html`.
- Push to `main` and Cloudflare deploys it.

Addon out of date or missing? Submit it on the site, or open an issue or pull request.

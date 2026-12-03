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
- `wrangler.jsonc`: ties it together. The Worker name must match the Cloudflare dashboard name.
- Data lives in a D1 database bound as `DB`. Wrangler creates it on the first deploy and the Worker
  creates its tables on first use. If the build log says it couldn't create it, make one in Cloudflare
  (Storage & Databases > D1 > Create, name `rlch-addons-db`) and add `"database_id": "<its id>"` next
  to `"database_name"` in `wrangler.jsonc`.
- Addon files are never stored here. READMEs and version notes load from GitHub in the visitor's browser.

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
- New addon: add its row to `A`, and add its id to the **end** of `ORDER`. Never reorder or remove
  `ORDER` entries: pack codes depend on their positions.
- New repo: add a source to `SOURCES` in `src/worker.js`, map the addon to it in `SRCID` (or `srcOf`),
  and add the author's GitHub name to `AUTH` in `public/index.html`.
- Verified submissions are not added to the list automatically; add them when you're ready.
- Push to `main` and Cloudflare deploys it.

Addon out of date or missing? Submit it on the site, or open an issue or pull request.

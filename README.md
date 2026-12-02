# RLCH Addons

Which RL Career Hub addons run in RLC Hub Addon Manager, what they clash with, and a modpack builder.
The whole site is `public/index.html`, served as static assets by a Cloudflare Worker (`wrangler.jsonc`).

## Updating the list

- Addon data is the `A` array near the bottom of `public/index.html`.
- New addon: add its row to `A`, and add its id to the **end** of `ORDER`. Never reorder or remove `ORDER` entries: pack codes depend on their positions.
- Push to `main` and Cloudflare deploys it.

Addon out of date or missing? Open an issue or a pull request.

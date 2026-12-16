# Freezer inventory MCP

Ryan and his wife can each connect their own Grok Bot to the shared freezer. The bot talks to a remote MCP server. Saves go through the same inventory functions as the phone app, and each save is recorded as the person who signed in.

## Why this lives on Supabase

The app is on Cloudflare Workers, and the Cloudflare connector is not signed in, so this does not deploy a new Worker. The Freezer Inventory project (`olgldvjabjhxkbnfpcwh`) is already the database the phones use. A Supabase Edge Function is a public HTTPS endpoint both Grok Bot accounts can reach. It does not need a second copy of the inventory rules.

Grok Bot can sign in to a remote MCP server with OAuth 2.1 or with a bearer token pasted once. OAuth would be a good fit, and Supabase Auth can act as that OAuth server, but Supabase always sends the consent page to the app's site URL plus `/oauth/consent`. That site URL is `https://freezer-inventory.ryanmercier88.workers.dev`. The deployed app has no consent page, and this change does not deploy one. A pasted Supabase access token also falls short: it expires in about an hour, and Grok Bot does not refresh a static header.

The working sign-in is a personal connection token:

1. Each person posts their own freezer email and password once to the connect address. Supabase rewrites Edge Function HTML to plain text on this project domain, so the connect address is a JSON API rather than a web form. A custom domain would be required to render HTML, and this project does not have one.
2. The function stores that person's refresh token encrypted. The encryption key is derived in the function from the server key and is not written into the database or the repository.
3. Grok Bot sends that person's token on every call. The function turns it into that person's Supabase session and calls the inventory functions with it.
4. `auth.uid()` is that person, so actor-only Undo matches the phone. The server key is used only to read and update the private connection row. It is never the inventory actor, and one person's token cannot act as the other.

## Addresses

| | |
| --- | --- |
| MCP endpoint | `https://olgldvjabjhxkbnfpcwh.supabase.co/functions/v1/freezer-mcp/mcp` |
| Connect address | `https://olgldvjabjhxkbnfpcwh.supabase.co/functions/v1/freezer-mcp/connect` |

Opening the connect address in a browser shows these same steps as plain text. It does not show a password form.

## How Ryan connects

1. On his own computer, create a token with the freezer email and password already used on the phone. In PowerShell:

```powershell
$body = @{ email = 'YOUR_EMAIL'; password = 'YOUR_PASSWORD' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'https://olgldvjabjhxkbnfpcwh.supabase.co/functions/v1/freezer-mcp/connect' -ContentType 'application/json' -Body $body
```

   Or with curl:

```bash
curl -sS -X POST 'https://olgldvjabjhxkbnfpcwh.supabase.co/functions/v1/freezer-mcp/connect' \
  -H 'Content-Type: application/json' \
  -d '{"email":"YOUR_EMAIL","password":"YOUR_PASSWORD"}'
```

2. Copy the `authorization` value. It is shown once and starts with `Bearer fzr_`. Close the terminal or clear the scrollback so the password is not left on screen.
3. In his Grok Bot, open **Connect apps** and choose **Add a custom connector**.
4. Name it `Freezer Inventory (Ryan)`.
5. Set the type to **Remote HTTPS**.
6. Set the server URL to `https://olgldvjabjhxkbnfpcwh.supabase.co/functions/v1/freezer-mcp/mcp`.
7. Add an HTTP header named `Authorization` and paste the `authorization` value.
8. Leave **OAuth Client ID** empty and choose **Add plugin**.

Ask the bot to list the freezers before the first change. The names today are **Chest Freez** and **Inside Freezer**.

## How his wife connects

She repeats those steps on her own computer and her own Grok Bot account. She uses her own freezer email and password, and she names the connector `Freezer Inventory` plus her name. She must not paste Ryan's token, and Ryan must not paste hers. A shared token would save both people's changes under one actor, and the phone's actor-only Undo would no longer tell them apart.

Voice chat uses the same connector. One spoken message can include several adds, removals, quantity changes, and moves. The bot should send them together through `apply_inventory`.

## Tools

| Tool | What it does |
| --- | --- |
| `list_freezers` | Names and in-stock counts. |
| `list_inventory` | Lists or searches one freezer or all of them. Search matches the phone app, including tags and close spellings. |
| `list_recent_changes` | The signed-in person's recent changes, for Undo. |
| `add_items` | One food uses `submit_inventory_item` (the phone's spelling path). Several foods in one freezer use `bulk_add_inventory`, so one Undo reverses that batch. |
| `remove_items` | Decrements through `change_inventory`. Zero stays stored. |
| `set_quantity` | Changes the count to an exact number through `change_inventory`. If the count moves underneath the update, that delta is undone. |
| `move_items` | Moves a quantity through `move_inventory`. The quantity defaults to 1. |
| `undo` | Undoes one of the signed-in person's own changes through `undo_inventory`. |
| `apply_inventory` | Applies a mixed list from one message. The list is checked first. If any part is ambiguous, nothing is saved. |

When the household has more than one freezer, an add with no freezer is refused. A removal, exact quantity, or move source with no freezer is applied only when that food is in stock in exactly one freezer, and the reply names it. If the food is in both, nothing is changed. The word "freezer" by itself is not a choice between Chest Freez and Inside Freezer.

## Secrets

Do not commit the service-role key, the database password, or a connection token. To sign out one person's other Grok connections, that person sends `"revoke_others": true` with their own email and password. It affects only that person's tokens.

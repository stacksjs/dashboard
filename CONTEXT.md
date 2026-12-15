# Stacks Dashboard — Domain Context (`CONTEXT.md`)

## Canonical Domain Terms

| Term | Meaning |
|---|---|
| **Board** | A named 2D grid wallboard (e.g., `studio`, `ops`) with `columns × rows` dimensions, theme mode (`light \| dark \| device \| auto`), solar coordinates, and optional auto-rotation interval. |
| **Tile** | A single positioned data module (`position: "a1:b2"`) belonging to a Board. Data fetching is decoupled from rendering: scheduled jobs or webhooks persist JSON payloads into `tiles`, and clients render from local SQLite + SSE push. |
| **TilePosition** | Spatie-style grid coordinate string (`"a1"` or `"a1:b2"`) mapping columns `a..z` and rows `1..99` to CSS Grid & Craft Zig 2D Grid line numbers. |
| **TileSnapshot** | A timestamped numeric sample attached to a Tile for rolling sparklines and trend deltas (ring-buffered to 120 samples per metric). |
| **TileDefinition** | A plugin entry registered via `defineTile()` specifying metadata, default span, refresh cadence, fetcher, and turnkey demo data. |
| **Integration** | A configured external connector (Open-Meteo, GitHub, ICS Calendar, HTTP Uptime, Music, Team, Webhook) with AES-256-GCM encrypted secrets. |
| **DevicePairing** | A short-lived 6-character Crockford Base32 code (`ABCD-12`) enabling zero-typing Apple TV & display pairing. |

## Rejected Synonyms
- Do **not** call Tiles "widgets" or "cards" in models, routes, or APIs.
- Do **not** call Boards "dashboards" or "pages" in models or APIs.

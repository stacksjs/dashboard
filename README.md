# Stacks Dashboard

A real-time, cross-platform studio wallboard built with [Stacks](https://stacksjs.com), [STX](https://github.com/stacksjs/stx), and [Craft](https://github.com/craft-native/craft). Inspired by [spatie/laravel-dashboard](https://github.com/spatie/laravel-dashboard) and modernized for **Web**, **native macOS AppKit**, and **native Apple TV (tvOS)** from one shared component codebase.

<p align="center">
  <img src="./.github/assets/wallboard-sonoma-horizon.png" alt="Stacks Dashboard running on 1080p Apple TV with Apple Sonoma Horizon backdrop and Liquid Glass tiles" width="100%" />
</p>

## Highlights

- **One codebase, four native targets**: Universal STX components render to Web (HTML + CSS Grid), native macOS AppKit (`NSView` + `NSVisualEffectView`), native iOS (`UIKit` + Safe Areas + Adaptive Liquid Glass), and native Apple TV (`UIKit` / `TVUIKit` + `UIVisualEffectView` + `UIFocusGuide` + `TVTopShelfProvider`).
- **Apple Liquid Glass UI & aerial backdrops**: Ships with Apple Sonoma Horizon, Sonoma Dark Motion (1080p looping video), and Radial Sky backdrops, plus a live `Scene` switcher in the floating Control Center pill bar.
- **Spatie-style Bento Grid (`a1:b2`)**: Position and span tiles using spreadsheet coordinates with live collision validation and a shared 2D weighted Zig Grid solver (`craft_native_grid_v2`) across Web, macOS, and tvOS.
- **Real-time Server-Sent Events (SSE)**: Every tile update, webhook push, or layout edit streams to all connected browsers, Mac displays, and Apple TVs in milliseconds over `/api/boards/:slug/stream`.
- **Stacks HQ suite & live open-source telemetry**:
  - **BugHQ**: Open, closed today, new today, and recent issues across all 15 Stacks open-source GitHub orgs with assignee avatars.
  - **StatusHQ**: Live uptime percentage, 20-bar health heartbeat strip, and per-service latency checks.
  - **AnalyticsHQ**: Live visitor count, 24h views, sparkline trend, and top referrers.
  - **LogHQ**: Structured log throughput, `2xx` / `warn` / `err` distribution bar, and live log tail.
  - **Stacks Ecosystem**: Dynamically discovers and aggregates 30-day npm downloads across all 665+ org-owned packages (`@stacksjs/*`, `@ts-cloud/*`, `@dtsx/*`, `craft-native`, `pickier`, `very-good-adblock`, and more).
  - **Team Work & Live AI Leaderboard**: Dedicated cards for Chris and Glenn with real GitHub avatars, active PRs, commits today, and real multi-member, multi-provider AI usage rankings (**Anthropic / Claude**, **OpenAI / Codex / ChatGPT**, and **Google / Antigravity / Gemini**) fed by both encrypted Cloud Admin API polling and opt-in privacy-first local CLI pushes (`/leaderboard`, `/settings`).
  - **Los Angeles Weather & Studio Audio**: Live Open-Meteo LA weather + 5-hour forecast rail, and a wide Now Playing bar showing the active source (**Apple Music**, **Spotify**, or **YouTube Music**), Up Next, and AirPlay output.
- **Zero-typing Apple TV pairing**: Pair an Apple TV in seconds via a 6-character code from `/settings` or the wallboard modal, with encrypted integration secrets (`AES-256-GCM`) stored locally in SQLite WAL.

## Gallery

### Apple Sonoma Motion Video (1080p Apple TV)

<p align="center">
  <img src="./.github/assets/wallboard-sonoma-motion.png" alt="Stacks Dashboard with Apple Sonoma Dark Motion looping video backdrop" width="100%" />
</p>

### Desktop Wallboard (`1440×900`) & Settings / Apple TV Pairing

<table>
  <tr>
    <td width="50%">
      <img src="./.github/assets/wallboard-desktop.png" alt="Stacks Dashboard desktop 1440x900 view" width="100%" />
    </td>
    <td width="50%">
      <img src="./.github/assets/settings-apple-tv-pairing.png" alt="Stacks Dashboard Settings, Theme, Integrations, and Apple TV Pairing" width="100%" />
    </td>
  </tr>
</table>

## Getting started

Requirements: **Bun >= 1.3.0** and **SQLite >= 3.47.2** (Xcode 16+ for macOS and tvOS builds).

```bash
# Install dependencies
pantry install

# Start the Web dev server and local SQLite API
./buddy dev
```

Open `http://localhost:3000` for the wallboard and `http://localhost:3000/settings` to configure themes, encrypted integrations, or pair an Apple TV.

## Commands

| Command | Description |
|---|---|
| `./buddy dev` | Run the Web wallboard and API server |
| `./buddy dev:desktop` | Launch the native macOS AppKit desktop app with HMR |
| `./buddy dev:mobile` | Build and launch the native iOS & Android mobile apps |
| `bun run dev:tvos` | Watch and rebuild the Apple TV (tvOS) native STX screen bundle |
| `./buddy build:desktop` | Build the production macOS `.app` bundle |
| `./buddy build:mobile` | Build both native iOS & Android mobile projects (`./buddy build:ios` / `./buddy build:android`) |
| `bun run build:tvos` | Compile the Apple TV (tvOS) native STX bundle (`TV`, `TVPairing`) & manifest |
| `bun run ai:sync -- ... --save` | Push local aggregate Claude / Codex / Antigravity token counts & save (`0600`) |
| `bun run ai:sync:watch` | Continuously sync all saved local AI providers (`bun run ai:sync:install` for macOS LaunchAgent) |
| `bun run make:tile MyMetric` | Scaffold a new custom tile component and registry entry |
| `./buddy test` | Run the unit and API test suite |
| `./buddy lint` | Lint with Pickier (`./buddy lint:fix` to auto-fix) |

## Pushing live data via webhook

Any CI job, monitoring script, or agent can push live data to any tile. All connected Web, macOS, and Apple TV clients update over SSE immediately:

```bash
curl -X POST http://127.0.0.1:3280/api/tiles/metrics/push \
  -H 'Content-Type: application/json' \
  -d '{"board":"studio","data":{"label":"Edge Throughput","value":"54.1k","delta":"+18%"}}'
```

## Deploying to Apple TV (TestFlight via Pantry)

[pantry.json](./pantry.json) is preconfigured for `com.stacksjs.dashboard.tv`. With Pantry's tvOS App Store Connect support (`provisionTvOsApp`, `deliverTvOsTestFlight`, `publishNativeTvOs`), you can provision the `TVOS_APP_STORE` profile, validate/upload the signed `.ipa` via `xcrun altool -t appletvos`, and distribute directly to TestFlight for installation on an Apple TV.

## Project structure

```text
app/
  Dashboard/
    Database.ts        # SQLite WAL store, boards, tiles, team_members, ai_accounts, ai_usage_snapshots & pairings
    AiProviders.ts     # Extensible Claude, Codex/ChatGPT & Antigravity/Gemini registry + Cloud Admin pollers
    AiSyncService.ts   # Credential verification, Cloud API sync & opt-in local collector runner
    LocalAiCollectors.ts # Privacy-first aggregate local CLI token collectors (never reads prompts)
    TileRegistry.ts    # Live fetchers (Open-Meteo, npm downloads, GitHub, ICS Calendar, uptime, AI usage)
    IcsParser.ts       # Zero-dependency RFC 5545 ICS calendar feed parser
    ApiHandler.ts      # Validated REST + SSE (/api/boards/:slug/stream) + AI accounts, integrations & pairing
    GridPosition.ts    # Spatie coordinate parser (a1:b2) & collision detection
    SolarTheme.ts      # NOAA sunrise/sunset automatic dark/light calculation
    SecretCipher.ts    # AES-256-GCM integration & AI secret encryption + ingest tokens
    SafeFetch.ts       # SSRF-safe HTTP client with timeout & size bounds
  Desktop/
    Agent.ts           # Embedded Bun API agent + opt-in local AI collector for macOS desktop builds
    SyncConfig.ts      # Mode-0600 local sync profile (~/.config/stacks-dashboard/sync.json) & macOS LaunchAgent
    SyncAiUsage.ts     # Local AI CLI sync (`--save`, `--all`, `--watch`, `--status`, `--install-agent`)
  Commands/            # Custom Buddy commands (make:tile)
resources/
  components/Dashboard/
    DashboardTile.stx  # Universal Liquid Glass tile wrapper (Web + macOS + iOS + tvOS)
    Tiles/             # TimeWeather, TeamWork, AiTokenUsage, AnalyticsHQ, StatusHQ, BugHQ, LogHQ, EcosystemDownloads, NowPlaying, ...
  views/               # Web wallboard (index.stx), live AI leaderboard (leaderboard.stx) & settings (settings.stx)
  native/
    desktop/           # Native macOS AppKit screens (Main.stx, Settings.stx)
    mobile/            # Native iOS screens (Main.stx, Leaderboard.stx, Settings.stx)
    tv/                # Native Apple TV tvOS screens (TV.stx, TVPairing.stx)
public/assets/
  media/               # Apple Sonoma Horizon, Sonoma Dark Motion MP4, and Radial Sky backdrops
  avatars/             # Local team avatars
  styles/dashboard.css # Apple Liquid Glass web design system
```

## License

MIT. Built by [Stacks.js](https://stacksjs.com).

# Codec Inspector

Offline, single-file browser app that finds where lossy encoding may be audible and lets the user listen and compare.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/codec-inspector/src/` — plain JS modules; `build.mjs` produces `dist/index.html`; `pnpm --filter @workspace/codec-inspector test` runs the in-app self-tests in Chromium from file://

## Architecture decisions

- No framework, server or network: everything (FFmpeg wasm, worker, fonts) is inlined so it opens from file://
- `@ffmpeg/core` stays on 0.12.10: 0.13.0 ignores `wasmBinary`
- FFmpeg runs on an enlarged stack, otherwise stereo libopus crashes
- Bands removed by a codec low-pass (above 10 kHz) are excluded from detection only, never from the NMR self-test values

## Product

_Describe the high-level user-facing capabilities of this app once they exist._

## User preferences

- Follow the Codec Inspector spec exactly; never change self-test expected values or thresholds to make a test pass
- The listener view and exports never show dB amounts, severity or flag counts

## Gotchas

_Populate as you build — sharp edges, "always run X before Y" rules._

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details

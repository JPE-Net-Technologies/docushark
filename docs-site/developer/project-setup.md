---
title: Project Setup
description: Set up the DocuShark repo locally — prerequisites, install steps, dev commands, and tests.
---

# Project Setup

This page covers everything you need to start developing DocuShark locally.

## Prerequisites

1. **Bun** — JavaScript runtime and package manager ([bun.sh](https://bun.sh))
2. **Rust toolchain** — via [rustup](https://rustup.rs) (stable channel)
3. **Platform dependencies** — see [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/)
4. **Task** *(optional)* — task runner ([taskfile.dev](https://taskfile.dev)) for convenient commands

::: details Linux (Debian/Ubuntu)
```bash
# System dependencies for Tauri
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev \
  librsvg2-dev patchelf
```
:::

::: details macOS
```bash
# Xcode command line tools (provides system headers)
xcode-select --install
```
:::

::: details Windows
Install the **Desktop development with C++** workload from the Microsoft C++ Build Tools, as the [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) describe.
:::

## Getting the Code

```bash
git clone https://github.com/JPE-Net-Technologies/docushark.git
cd docushark
bun install

# The desktop crate bundles the offline docs. Build them once.
cd docs-site && bun install && bun run build:offline && cd ..
```

## Development Commands

| Command | Description |
|---------|-------------|
| `bun run dev` | Start Vite dev server (web only) |
| `bun run tauri:dev` | Start Tauri desktop app with hot-reload |
| `bun run typecheck` | Run TypeScript type checking |
| `bun run test` | Run Vitest in watch mode |
| `bun run test --run` | Run all tests once |
| `bun run build` | Production web build |
| `bun run tauri:build` | Build desktop installer |
| `task check` | Run the typecheck and the frontend and desktop tests (requires Task) |

### Rust: desktop backend & relay

There are two Rust crates. The `src-tauri/` crate is the desktop shell; the
standalone **`relay/`** crate is the collaboration server — the component the
[REST API](./rest-api), [MCP Tools](./mcp-tools), and
[Wire Protocol](./collaboration-protocol) pages document.

```bash
# Desktop backend (src-tauri/)
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml

# Standalone relay (its own crate)
cargo check --manifest-path relay/Cargo.toml
cargo test --manifest-path relay/Cargo.toml
```

## Build the Desktop App {#build-the-desktop-app}

Signed installers aren't published yet, so building from source is how to get the desktop app. With the prerequisites above installed, run `bun run tauri:build`. The first build takes a few minutes while Rust compiles its dependencies. The installers land in:

| Platform | Output location |
|----------|-----------------|
| macOS    | `src-tauri/target/release/bundle/dmg/` and `macos/` |
| Windows  | `src-tauri/target/release/bundle/nsis/` and `msi/` |
| Linux    | `src-tauri/target/release/bundle/appimage/` and `deb/` |

::: info
The macOS `.app` you build is unsigned. On first launch, right-click it and choose **Open**, then **Open** again in the dialog, to get past Gatekeeper.
:::

## Project Layout

```
docushark/
├── src/                    # TypeScript source
│   ├── math/               # Vec2, Mat3, Box, geometry utilities
│   ├── engine/             # Camera, Renderer, InputHandler, SpatialIndex
│   ├── store/              # Zustand stores (Document, Session, History…)
│   ├── shapes/             # Shape handlers and libraries
│   ├── collaboration/      # Protocol, sync providers, offline queue
│   ├── storage/            # BlobStorage, RelayDocumentCache, TrashStorage
│   ├── ui/                 # React components (Toolbar, PropertyPanel…)
│   ├── platform/           # Desktop/web capability layer; the only importer of @tauri-apps/*
│   └── plugins/            # Panel extension registry
├── src-tauri/              # Rust backend
│   ├── src/
│   │   ├── lib.rs          # Tauri commands, docs server, window setup
│   │   └── main.rs         # Entry point
│   ├── Cargo.toml
│   └── tauri.conf.json     # Tauri build and window config
├── relay/                  # Standalone Rust relay (Axum + Tokio): WebSocket
│                           # sync, authoritative Y.Doc, REST, MCP, OIDC auth
├── docs-site/              # VitePress documentation site
├── vite.config.ts          # Vite + Vitest config
├── tsconfig.json           # TypeScript config (strict mode)
└── Taskfile.yml            # Task runner definitions
```

## TypeScript Configuration

The project uses strict TypeScript with additional flags beyond `strict: true`:

| Flag | Effect |
|------|--------|
| `noUncheckedIndexedAccess` | Index access returns `T \| undefined` |
| `exactOptionalPropertyTypes` | Optional properties require explicit `undefined` |
| `noPropertyAccessFromIndexSignature` | Forces bracket notation for index signatures |
| `noUnusedLocals` / `noUnusedParameters` | Unused variables are errors |
| `noImplicitReturns` | All code paths must return |

The path alias `@/*` maps to `./src/*` and is configured in both `tsconfig.json` and `vite.config.ts`.

## Testing

Tests use **Vitest** with jsdom environment. Test globals (`describe`, `it`, `expect`) are available without imports. Test files live alongside source code with `.test.ts` suffix.

```bash
# Run a single test file
bun run test src/engine/Camera.test.ts

# Run tests with browser UI
bun run test:ui
```

| Module | Coverage |
|--------|----------|
| `/src/math/` | Vec2, Mat3, Box, geometry |
| `/src/engine/` | Camera, InputHandler, Renderer, SpatialIndex, HitTester, ToolManager |
| `/src/store/` | DocumentStore, SessionStore, PageStore, HistoryStore, connectionStore |
| `/src/shapes/` | Shape handlers, bounds, transforms, library shapes |
| `/src/collaboration/` | Protocol, sync providers, offline queue, SyncStateManager |
| `/src/storage/` | RelayDocumentCache, TrashStorage |
| `/src/types/` | Document model types and validation |

The suite spans well over a thousand tests; run `task check` for the current
count. (`bun run test --run` reports the exact totals locally.)

::: tip
Run `task check` to typecheck and test in one command. It skips the docs build and the relay tests, which CI also runs.
:::

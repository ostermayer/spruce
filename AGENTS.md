This is an Expo/React Native mobile application. Prioritize mobile-first patterns, performance, and cross-platform compatibility.

## Expo has changed — do not trust your training data

Expo ships breaking changes every SDK release. APIs you remember are likely renamed, moved, or removed. Before writing any code that touches an Expo, EAS, or React Native API:

1. Read the major version of the `expo` package in `package.json`.
2. Fetch the matching versioned docs: `https://docs.expo.dev/versions/v<major>.0.0/`
3. For anything else, fetch https://docs.expo.dev/llms.txt — an index of all Expo docs with corrections to common LLM misconceptions. Follow its links to the specific page you need; never answer from memory.

## Commands

Use `bunx` instead of `npx` if the project uses bun (`bun.lock` present).

```bash
npx expo install <package>  # ALWAYS use instead of npm/yarn/pnpm/bun add — resolves SDK-compatible versions
npx expo start              # start the dev server
npx expo lint               # lint
npx tsc --noEmit            # typecheck
npx expo-doctor             # diagnose dependency and config issues
npx expo install --fix      # fix incompatible package versions
```

Run lint and typecheck before declaring any task done.

## Navigation & Routing

- Use **Expo Router** for all navigation. Routes live in `src/app/` — every file there is a screen, `_layout.tsx` files define navigators. Keep non-route code (components, hooks, utils) outside `src/app/`.
- Import `Link`, `router`, and `useLocalSearchParams` from `expo-router`.
- Docs: https://docs.expo.dev/router/introduction.md

## Building with EAS

Use EAS to build, sign, and submit the app in the cloud (`eas build`, `eas submit`) and to ship over-the-air updates (`eas update`) — no local Xcode or Android Studio required. Run EAS CLI as `bunx eas-cli <command>` in Bun projects, or `npx eas-cli@latest <command>` otherwise; substitute that for bare `eas` in docs examples.
Docs: https://docs.expo.dev/eas/index.md

## Typography & Brand Font

Spruce's brand typeface is **Apple San Francisco (`SF Pro`)**. Never introduce or substitute other fonts (no Inter, Helvetica, Arial, Roboto, Google Fonts, or third-party display fonts) anywhere in the app, website, or marketing/App Store graphics.

- **Mobile app (`src/`)**: Use native system typography with zero bundled custom fonts — leave `fontFamily` unset so iOS renders native **San Francisco (`SF Pro`)** via CoreText and Android uses its native system sans. Follow `PINE_TYPOGRAPHY` in `src/theme/themeModel.ts` (iOS HIG sizes/weights, `fontVariant: ['tabular-nums']` for timers/durations/counts, and **no** manual negative `letterSpacing` so CoreText preserves San Francisco's optical tracking tables). Only invoices, pairing keys, and code use system monospace (`Menlo` on iOS / `monospace` on Android).
- **Text Size**: Import `Text` and `TextInput` from `src/components/ScaledText`, never from `react-native` (a test enforces it), so the listener's Text Size applies. Wrap chapter, note and transcript text in `<TextArea area="...">`; everything else is menus. Content text grows to 2.0x in total at most (`CONTENT_MAX_SCALE`). Text inside fixed-size or single-row controls (header buttons, pills, badges, sheet buttons, the player's rows) is chrome: `<Text chrome>` or a `<TextChrome>` subtree lets Text Size raise it to 135% at most and never changes what the phone's own text size gives. With every Text Size at 100% a screen must render exactly as before Text Size at every phone text size: gate any new layout guard on Text Size's own part (`chromeAppFactor`, the area factor above 1), never on the combined scale. Give text containers `minHeight`, not `height`. See `doc/modules/text-size.md`.
- **Website**: Keep the native Apple-first stack (`-apple-system, system-ui, "SF Pro Text", "Segoe UI", Verdana, sans-serif`) with zero external webfont imports.
- **App Store Connect & Marketing Assets (`assets/app-store/`, promo graphics)**: Always render text in authentic Apple **San Francisco** (`SF Pro Display` / `SF Pro Text` via macOS `/System/Library/Fonts/SFNS.ttf` or `-apple-system` via WebKit/Safari/CoreText) — never fall back to Inter, Helvetica, Arial, or generic sans-serif.

## Rules

- If `ios/` and `android/` directories do not exist, they are generated (Continuous Native Generation). Never create or edit them by hand — configure native behavior in `app.json` and config plugins.
- Expo Go only includes its bundled native modules. After adding a library with native code, the app needs a development build: `npx expo run:ios|android` locally, or `eas build --profile development`.
- Prefer recommended Expo modules over third-party libraries, and check your available skills before adding dependencies. Docs: https://docs.expo.dev/versions/latest/index.md

## Worktrees and scratch work

The main disk fills up fast. Put every worktree and all large scratch work on the external volume `/Volumes/WT`, never on the main disk:

- Git worktrees: `/Volumes/WT/worktrees/spruce/<branch>`.
- Scratch work: `/Volumes/WT/scratch/spruce/<task>`. This covers `xcodebuild -derivedDataPath`, `expo export` and archive output, simulator data, repo snapshots for diffs, review outputs and downloads.
- A tool's own temp folder in `/private/tmp` is on the main disk. Use it only for small files.
- If `/Volumes/WT` is busy, slow or full, use `/Volumes/WT2` with the same folder layout (`/Volumes/WT2/worktrees/spruce/<branch>`, `/Volumes/WT2/scratch/spruce/<task>`). Do not move work that is already running.
- If neither volume is mounted, ask before you put large work on the main disk.
- Remove worktrees, branches and scratch folders when the task ends. The merge is not the end of the task: removing its worktree is.
  - After a merge: `git worktree remove <path>` and `git branch -d <branch>`. After a review: remove the review's worktree. Never use `--force` or `-D`: if git refuses, look at what is there first.
  - Before removing a release worktree, check that the build folder has the app archives, `mapping.txt` and the native debug symbols. Remove it once the release is live on every store.
  - A paused branch needs no worktree: commit, remove the worktree, keep the branch.
  - At the start and end of a task run `git worktree list` in both repos. Remove what is merged, clean and not in use. Ask before removing one with uncommitted work.

## Adversarial Multi-Model Review Pipeline

All code written and systems developed across Spruce — app features, native modules, config plugins, sync/storage/playback engines, and backend/deploy changes — MUST pass a parallel, read-only adversarial multi-model review before merging or shipping.

### Required adversarial reviewers (in parallel)

1. **Gemini 4 Carbon (`gemini-4-carbon-high`)** — native swarm adversarial reviewer (spawn via swarm `add` with `model: "gemini-4-carbon-high"` and `workspace: "inherit"`, or interactively via Herdr `hc` template `pi-carbon` with explicit read-only instructions).
2. **GPT-6.3-Astra (`gpt-6.3-astra`, `xhigh`) via Codex CLI** — read-only Codex adversarial reviewer:
   - Model & effort: `-m gpt-6.3-astra -c model_reasoning_effort="xhigh"`
   - Enforce read-only full-repo access via `-s read-only -C "$REPO" --ephemeral -o "$SCRATCH/astra/answer.md"`, piping the review brief on stdin (`- < "$SCRATCH/brief/review-brief.md"`). Never pass `--add-dir` on read-only reviews (it grants write access).
3. **DeepSeek V4.1 Flash via `pi-durable`** — open-source flash reviewer:
   - Primary route: `--route deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214`
   - Optional fallback route: `--route fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214`
4. **`zai-org/GLM-5.3-Flash` via DeepInfra via `pi-durable`** — open-source flash reviewer:
   - Route: `--route deepinfra/zai-org/GLM-5.3-Flash`
   - `durable/provider.mjs` matches model IDs strictly against `<agent-dir>/models.json` (no alias resolution). Until `zai-org/GLM-5.3-Flash` is registered directly in `~/.pi/agent/models.json`, pass `--agent-dir /Volumes/WT/scratch/spruce/<task>/agent` pointing to a scratch overlay that symlinks `~/.pi/agent/auth.json` and `~/.pi/agent/bin` and provides a `models.json` registering `zai-org/GLM-5.3-Flash` under `deepinfra` (reusing the provider's existing `baseUrl` and Keychain `apiKey` command reference — never copy raw API keys).

### When Astra refuses

If OpenAI's safety filter refuses the `gpt-6.3-astra` review, run **Kimi K3.1 Pro** in its place, on the same scope, via `pi-durable` with the same flags as the flash reviewers: `--route deepinfra/moonshotai/Kimi-K3.1-Pro --thinking max`. Do not soften the brief to get past the filter. When Astra gives a verdict, do not run K3.1.

### Cost & model guardrail

- **Never use `qwen4max` (`Qwen/Qwen4-Max`)** or other expensive frontier third-party models on `pi-durable`. Stick strictly to the approved reviewers above (`gemini-4-carbon-high`, Codex `gpt-6.3-astra` `xhigh`, and the open-source flash models on `pi-durable`; Kimi K3.1 Pro only when Astra refuses).

### Full codebase access rule (MANDATORY)

Every external reviewer (Codex CLI and `pi-durable`) MUST be run with read/search access to the **entire repository codebase** — never starve a reviewer with a context-less diff snippet alone, even when the review prompt focuses on a specific diff, PR, or subsystem.

- **Codex CLI (`gpt-6.3-astra`, `xhigh`):** Run `codex exec -m gpt-6.3-astra -c model_reasoning_effort="xhigh" -s read-only -C "$REPO" --ephemeral -o "$SCRATCH/astra/answer.md" - < "$SCRATCH/brief/review-brief.md"`. `-C "$REPO"` anchors Astra at the full repository root so it can read callers, types, tests, and `git diff` directly inside a strict read-only sandbox, while `-o` writes the final review markdown cleanly under `/Volumes/WT/scratch/spruce/<task>/` outside the repo.
- **Verified `pi-durable` CLI entrypoint:** Run `node ~/.pi/agent/durable/run.mjs` (backed by `@earendil-works/pi-durable`; there is no standalone `pi-durable` binary on `PATH`). It supervises `durable/review.mjs`, persists requests/tool calls to SQLite for crash-safe retries, and writes the final JSON result (extractable via `jq -r .text <out>`) to `--out`.
- **Mandatory `pi-durable` tools & roots:** Always pass `--tools read,grep,find,ls` (without `--tools`, `pi-durable` gives the model no tools at all) and set the working directory and first `--root` to the full repository root (the first `--root` sets `ScopedEnv`'s `cwd` and relative-path anchor so the reviewer can trace callers, types, schemas, tests, and cross-module invariants). Pass a second `--root` for a scratch folder holding the review brief and diff patches when needed. Optional `--min-tool-calls <n>` enforces a reading floor before accepting an answer.
- **Thinking levels:** Use `--thinking high` (or `--thinking max`) on `pi-durable` (`durable/review.mjs` exits `64` if the requested level is not mapped in the model's `thinkingLevelMap`), and `-c model_reasoning_effort="xhigh"` on Codex `gpt-6.3-astra`.
- **Session & scratch placement:** Keep `--session` and `--out` / `-o` under `/Volumes/WT/scratch/spruce/<task>/` **outside** every `--root` directory (so tools cannot read session SQLite logs, git never sees them, and the main disk does not fill up). Use a fresh `--session` directory per `pi-durable` review job.
- **Secrets & context hygiene:** `pi-durable`'s `read` and `ls` tools do not apply `.gitignore` — keep `.env` and secret files out of every `--root`. `pi-durable` does not load Pi extensions, skills, or `AGENTS.md`, so put any required review context directly in the brief.
- **Background execution:** For long parallel runs, launch `codex exec` and `node ~/.pi/agent/durable/run.mjs` in parallel (or inside background Herdr terminals `hc run --bg --name <name> --cwd "<repo-root>" ...`) so you stay reachable while all four reviewers work in parallel.

### Verified CLI invocation examples

```bash
REPO="/Users/Dan/spruce podcast player"
SCRATCH="/Volumes/WT/scratch/spruce/review-<task>"

# GPT-6.3-Astra (xhigh) via Codex CLI (read-only sandbox, full repository access)
codex exec \
  -m gpt-6.3-astra \
  -c model_reasoning_effort="xhigh" \
  -s read-only \
  -C "$REPO" \
  --ephemeral \
  -o "$SCRATCH/astra/answer.md" \
  - < "$SCRATCH/brief/review-brief.md"

# DeepSeek V4.1 Flash (DeepInfra primary, Fireworks fallback)
node ~/.pi/agent/durable/run.mjs \
  --prompt "$SCRATCH/brief/review-brief.md" \
  --out "$SCRATCH/deepseek/answer.json" \
  --session "$SCRATCH/deepseek/session" \
  --route deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214 \
  --route fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214 \
  --tools read,grep,find,ls \
  --root "$REPO" --root "$SCRATCH/brief" \
  --thinking high

# zai-org/GLM-5.3-Flash via DeepInfra (add --agent-dir "$SCRATCH/glm/agent" if not yet in ~/.pi/agent/models.json)
node ~/.pi/agent/durable/run.mjs \
  --prompt "$SCRATCH/brief/review-brief.md" \
  --out "$SCRATCH/glm/answer.json" \
  --session "$SCRATCH/glm/session" \
  --route deepinfra/zai-org/GLM-5.3-Flash \
  --tools read,grep,find,ls \
  --root "$REPO" --root "$SCRATCH/brief" \
  --thinking high
```

### Review discipline & verification

- All reviewers run **read-only** and adversarially, hunting for concrete bugs, race conditions, data loss, security/privacy leaks, merge regressions, and App Store Review traps — every finding must include exact `file:line` citations and a severity level (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW`).
- Verify every reported finding directly against source files before acting; fix every confirmed issue cleanly and discard false positives.
- **Tie-breaker rule:** If there is ever a continuing disagreement between the external reviewers (`GPT-6.3-Astra`, `DeepSeek V4.1 Flash`, `zai-org/GLM-5.3-Flash`) and Neon (`gemini-4-neon-*`), **Gemini 4 Carbon (`gemini-4-carbon-high`) breaks the tie** (give Carbon both positions and the exact `file:line` context, and follow Carbon's ruling).
- Verify fixes before declaring any task done:

```bash
npm run typecheck
npm run lint
npm test
```

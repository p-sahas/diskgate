# Contributing to DiskGate

Thank you for your interest in contributing to **DiskGate**!

Before opening a Pull Request, please read [`AGENTS.md`](AGENTS.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md) to understand the project's safety invariants and module boundaries.

## Core Contribution Rules
1. **Strict Human Supervision:** Never introduce automatic background cleaning, silent uninstalls, or unconfirmed one-click deletions.
2. **Backend Safety Gate:** All file/folder removals must pass through `src-tauri/src/safety/guard.rs` and `src-tauri/src/safety/executor.rs`.
3. **No Hardcoded User Paths:** Always resolve paths dynamically via environment variables or the `dirs` crate.
4. **No `.unwrap()` in Production Paths:** Return structured `Result<T, AppError>` errors from Tauri commands.

## Adding New Cleanup Rules (`rules/cleanup_rules.yaml`)
Adding new developer or OS cache rules is one of the easiest ways to contribute:
1. Add a new rule entry in `rules/cleanup_rules.yaml` with a unique `id`, clear `description`, `category`, and accurate `risk` level (`safe`, `review`, or `caution`).
2. Use dynamic environment variables (`%TEMP%`, `%LOCALAPPDATA%`, `%APPDATA%`, `%USERPROFILE%`) rather than hardcoded paths.
3. Prefer conservative `min_age_days` defaults for `review` and `caution` rules.
4. Explain in your PR description what the target cache is, how it is regenerated if deleted, and how you tested it locally.

## Pull Request Checklist
- [ ] Changes are scoped to a single feature, rule, or bugfix.
- [ ] `cargo check` and `cargo test` pass inside `src-tauri/`.
- [ ] `npm run build` succeeds with zero TypeScript errors.
- [ ] Any new safety-sensitive logic includes unit tests in Rust.
- [ ] No local logs, databases, build artifacts, or personal paths are staged in Git.

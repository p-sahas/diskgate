# DiskGate — Project Rules & Engineering Invariants

## 0. Project Identity
- **Product Name:** DiskGate
- **Crate / Binary Name:** `diskgate`
- **Tauri Bundle Identifier:** `io.github.p-sahas.diskgate`
- **Repository:** `https://github.com/p-sahas/diskgate`

## 1. Non-Negotiable Safety Rule: Strict Human Supervision
DiskGate analyzes disk usage, cleans junk/developer caches, and manages installed applications. **Zero destructive action may ever happen automatically.**
- **NEVER** implement background auto-cleaning, scheduled silent deletions, or one-click unconfirmed deletes.
- **Every** deletion or uninstall must follow this exact pipeline:
  1. **Scan / Detect** (strictly read-only).
  2. **Stage** (user explicitly checks/selects items into the Review Queue).
  3. **Review Modal** (displays exact full paths, item count, total bytes to be freed, and target action: Recycle Bin vs. Uninstaller).
  4. **Explicit Confirmation** (user clicks a deliberate confirmation button; for permanent deletes or uninstalls, require an explicit secondary confirmation or checkbox).
  5. **Execute & Audit** (log every executed action with timestamp, path, size, and outcome to a local JSONL audit log).
- **Soft Delete Default:** All file/folder deletions MUST default to moving items to the OS Recycle Bin via the `trash` Rust crate. Permanent deletion (`std::fs::remove_*`) must be disabled by default and gated behind an explicit user opt-in warning.
- **Protected Path Denylist:** The Rust backend MUST enforce a hardcoded, non-bypassable denylist before any delete call. Block:
  - Drive roots (`C:\`, `D:\`, etc.)
  - `C:\Windows` (except explicitly whitelisted safe cache subpaths like `C:\Windows\Temp`)
  - `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData` (root level)
  - User root folders (`%USERPROFILE%`, `Desktop`, `Documents`, `Pictures`, `Downloads` roots)
  - Any directory containing `.git` unless explicitly overridden by the user in a high-friction warning dialog.

## 2. Tech Stack & Architecture
- **Framework:** Tauri v2 (Rust backend in `src-tauri/`, React + TypeScript + Tailwind CSS frontend in `src/`).
- **Backend (Rust):**
  - Use `jwalk` or `rayon` + `walkdir` for parallel filesystem scanning.
  - Use `serde` / `serde_yaml` for loading declarative cleanup rules from `rules/cleanup_rules.yaml`.
  - Keep all filesystem, registry, and process logic strictly inside `src-tauri/src/` modules (`scanner`, `analyzer`, `cleaner`, `app_manager`, `safety`).
  - Expose clean, strongly typed Tauri commands with explicit `Result<T, AppError>` error handling. No `.unwrap()` or `.expect()` in production command paths.
  - Avoid `unsafe` Rust unless strictly necessary for Win32 API calls, and document the safety invariant on every `unsafe` block.
- **Frontend (React + TypeScript):**
  - Strict TypeScript (`strict: true`). Define matching TypeScript interfaces for all Tauri IPC payloads.
  - Dark-first, minimalist, high-density utility UI.
  - Never trigger destructive Tauri commands directly from a list item click—always route through the Review Queue and Confirmation Modal.

## 3. Open-Source & Git Hygiene
- **Never** hardcode personal usernames, local machine paths (e.g., `C:\Users\...`), or private tokens in application code. Always resolve paths dynamically via environment variables or `dirs`/`directories` crates.
- Keep commits and diffs scoped. Do not modify unrelated files.
- Before reporting any task complete, run:
  - `cargo check` and `cargo test` inside `src-tauri/`
  - `npm run build` (or `pnpm build`) in the root directory

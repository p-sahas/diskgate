# DiskGate — System Architecture

## Core Principle
Read-only analysis is fast and decoupled from destructive actions. All destructive actions are centralized behind a single `safety::executor` gate that enforces path guards, explicit user approval, Recycle Bin defaults, and JSONL audit logging.

## Backend Modules (`src-tauri/src/`)
- `scanner/`
  - Parallel directory walker returning a flat arena tree (`Vec<FileNode>` with `id`, `parent_id`, `name`, `path`, `size`, `is_dir`, `modified_at`).
  - Emits Tauri progress events (`scan:progress`) so the UI stays responsive on large drives.
  - Supports cancellation via `AtomicBool`.
- `analyzer/`
  - Computes folder rollups, top-N largest files, extension breakdowns, and age buckets.
  - Two-pass duplicate finder: group by exact byte size first, then hash collisions using `blake3`.
- `cleaner/`
  - Parses `rules/cleanup_rules.yaml`.
  - Resolves glob/env paths and returns **candidates only** (path, category, risk level, reclaimable bytes). Never deletes directly.
- `app_manager/`
  - Windows Registry reader (`HKLM`/`HKCU` Uninstall keys) + PowerShell/WinRT query for MSIX/AppX packages.
  - Estimates unused apps via install size and BAM/Prefetch metadata (best-effort, clearly labeled as heuristic).
  - Launches the app's native uninstaller interactively (`UninstallString`) so the user supervises the uninstall wizard—never runs silent/unattended uninstalls without explicit user opt-in.
  - Post-uninstall leftover scanner: proposes orphaned `%APPDATA%` / `%LOCALAPPDATA%` folders into the Review Queue for user approval.
- `safety/`
  - `guard.rs`: Canonicalizes paths, checks symlinks/junctions (never follow junctions into protected roots), and enforces the hardcoded Protected Path Denylist.
  - `executor.rs`: Receives an explicit user-approved `CleanupPlan`, executes via `trash::delete`, and appends every result to the local JSONL audit log.

## Frontend Views (`src/`)
1. **Drive Overview:** Drive capacity bars, quick scan trigger, reclaimable space summary.
2. **Storage Explorer:** Interactive Treemap / Sunburst + sortable folder tree + Top 100 Largest Files.
3. **Smart Cleanup (Supervised):** Categorized rule results (OS Temp, Browser Cache, Dev Caches like `node_modules`, `target`, `.venv`, Docker/HuggingFace caches) with checkboxes and risk badges (`Safe`, `Review`, `Caution`).
4. **App Manager:** Installed apps table (size, publisher, install date, last-used heuristic), supervised uninstall trigger, and leftover finder.
5. **Review Queue & Confirmation Modal (Global):** Persistent drawer showing everything staged for removal, total bytes to recover, and the mandatory Confirmation Modal.
6. **Audit Log:** Read-only history of past supervised cleanups.

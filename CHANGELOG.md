# Changelog

All notable changes to DiskGate are documented in this file.

## [1.0.0] - 2026-12-16

### Added
- **Expanded Cleanup Rules & In-App Rule Toggles:** Expanded `rules/cleanup_rules.yaml` to 36 rules covering Go (`go-build`, module cache), PHP Composer, Poetry, Bun, Deno, Playwright browsers, Ollama & LM Studio local models, Firefox caches, Windows `CrashDumps`, Direct3D shader caches, Vite (`.vite`), and Angular (`.angular`), with persistent per-rule enable/disable toggles (`Enable All` / `Disable Caution`) inside **Packages & Cache**.
- **Empty Folders & Broken Shortcuts Scanner (`Empty & Broken`):** Added a read-only scanner for outermost empty folders across drives/folders and a pure-Rust MS-SHLLINK `.lnk` parser detecting broken local shortcuts across Desktop, Start Menu, or custom folders, routed strictly through the Review Queue and Confirmation Modal.
- **Read-Only Folder Growth Snapshots:** Added a **Snapshots** sub-tab inside **Storage Explorer** to save scan checkpoints (top 250 folders at depth 1-3 in `%LOCALAPPDATA%\DiskGate\snapshots.json`), compare against the current scan or an earlier snapshot, and inspect `Grown` / `Shrunk` / `New` / `Removed` deltas.
- **Context Menus & Keyboard Shortcuts:** Added reusable right-click context menus (`Stage / Unstage`, `Open Folder`, `Open in File Explorer`, `Copy Full Path`, `Delete (Review & Confirm)…`) across Explorer, Packages & Cache, Duplicates & Similar, and Empty & Broken, plus `Ctrl+A` (select all non-protected items in view) and `Delete` (open Confirmation Modal for staged items).
- **Diagnostics & Crash Log Panel:** Added a **Diagnostics & Crash Log** sub-tab under **Audit Log** to inspect, copy, export, or explicitly clear `%LOCALAPPDATA%\DiskGate\crash.log`.
- **Distribution & Read-Only Update Checker:** Added a read-only sidebar **Check Updates** control querying GitHub Releases (with CSP allowlisting for `https://api.github.com` and strict URL allowlisting on `open_external_url`), plus an optional `publish-winget` job in `.github/workflows/release.yml` using Microsoft's official `wingetcreate` CLI (no third-party actions).

## [0.3.0] - 2026-12-14

### Added
- **Multi-Select & Bulk Supervised Actions:** Added tri-state **Select All / Deselect**, row-click selection, and `Shift+Click` range selection across **Storage Explorer**, **Packages & Cache**, **Duplicates & Similar** (including global **Select All Extras (Keep 1st)**), **Applications**, and **Startup**.
- **Batch Application & Startup Workflows:** **Applications** now supports a sequential **Guided Uninstall Queue** (preventing concurrent MSI collisions), supervised batch stale registry entry removal, and multi-app leftover scanning; **Startup** supports batch disable, batch registry removal, and staging selected Startup folder items.
- **Minimizable Deletion Dialog:** Added **Minimize** controls (plus `Escape` / backdrop minimize during execution), a live top-bar progress pill, a floating bottom-right progress card, a dismissible completion banner, and batch isolation so items staged while minimized are preserved.
- **Live Packages & Cache Scan Progress:** Added streamed rule progress (`smart_cleanup:progress`), live rule counter, progress bar, and **Cancel** button during Packages & Cache scans.
- **Per-Drive Recycle Bin Capacity Detection & Force Retry:** Reads per-volume Recycle Bin limits (`BitBucket\Volume` registry configuration), warns in `ConfirmationModal` before exceeding capacity (with **Switch to Force Delete**), and adds **Retry Failed with Force Delete…** in Review Queue and completion notices.
- **Bounded Preflight Nested `.git` Detection & Override Retry:** Automatically inspects staged folders for nested `.git` repositories (`check_staged_git_repos`) before confirmation so the supervised **Git Repository Override** checkbox appears upfront, and adds **Override & Retry .git Item(s)…** if items are blocked.
- **New DiskGate Application & Installer Icon:** Generated multi-resolution PNG and `icon.ico` (`16x16` to `256x256`) assets wired into both `diskgate.exe` (`build.rs`) and the NSIS installer (`tauri.conf.json` `bundle.windows.nsis.installerIcon`).

### Fixed & Hardened
- **Mid-Deletion Crash Eliminations:** Held a persistent Windows STA COM apartment (`StaComGuard`) across the entire `recycle_bin` loop on a dedicated `8 MiB`-stack OS thread (`diskgate-cleanup`) rather than tearing down COM per item on Tokio worker threads.
- **Iterative Force Delete:** Rewrote `force_remove_tree` iteratively on the heap (`MAX_TREE_DEPTH = 512`) to prevent call-stack overflows on deep trees and skip recursing into directory reparse points.
- **Panic Isolation, IPC Throttling & Diagnostics:** Wrapped per-item deletion and worker execution in `catch_unwind`, throttled `cleanup:progress` emissions to `80 ms`, added best-effort panic logging to `%LOCALAPPDATA%\DiskGate\crash.log`, and added a React `ErrorBoundary`.
- **Long-Path / Ancestor Deduplication & UI Responsiveness:** Added `\\?\` verbatim fallback lookup for `NotFound` paths > 260 chars or trailing spaces/dots, deduplicated child paths already covered by a staged parent folder in the same batch, converted blocking Tauri commands to `async` + `spawn_blocking`, added list pagination and larger ergonomic controls, and removed the post-delete full-drive rescan fallback.

## [0.2.0] - 2026-12-09

### Added
- **Always-Admin Release Manifest (`requireAdministrator`):** Windows release builds now request UAC elevation automatically on launch (with `longPathAware` enabled) so `Program Files`, HKLM registry entries, delete-on-reboot scheduling, and Standby RAM clearing work immediately without permission errors. Debug and test builds remain un-elevated.
- **Whole-Drive Similar Files Finder:** Added three near-duplicate modes alongside exact `blake3` matching in **Duplicates & Similar**:
  - **Similar Images:** Windows WIC 64-bit perceptual dHash across resized, re-saved, or edited images.
  - **Similar Names:** Groups repeated downloads and versioned filenames (such as `report (1).pdf` and `report_final_v2.pdf`).
  - **Similar Text:** 64-bit SimHash fingerprinting for near-duplicate text, docs, configs, and source files.
  - **All Local Drives & OS Pruning:** Scan a folder, individual drive, or **All Local Drives** with automatic OS/cache directory pruning.
- **Fast Single-Folder Refresh:** Added `refresh_scanned_folder` (**Refresh Folder**) to re-index only the open directory and propagate size/file-count deltas up to the scan root without rescanning the full drive.
- **Supervised Startup Apps Manager:** View Windows `HKCU` and `HKLM` `Run` keys plus Startup folders, detect missing targets, toggle enable/disable state via `StartupApproved`, and remove stale startup entries with confirmation and audit logging.
- **Opt-In Force Delete & `.git` Override:** Added **Force Delete (Permanent)** (disabled by default, requires typing `DELETE` and secondary confirmation) that clears read-only/hidden/system attributes (`SetFileAttributesW`) and optionally schedules deletion on reboot for locked files (`MoveFileExW`). Added a high-friction override checkbox for `.git` repositories and fixed OneDrive placeholder false positives.
- **Ghost / Missing Software Detection:** **Applications** detects Win32/AppX entries missing from disk, auto-refreshes when the window regains focus, and supports supervised **Remove Entry…** cleanup for stale Uninstall keys.
- **Direct Delete UX & Dark-Mode Polish:** Added toolbar **Delete (N)…** and per-row Delete buttons across Explorer, Smart Cleanup, Duplicates & Similar, and Review Queue; added Back/Forward navigation; enabled `color-scheme: dark` for native form controls; added live version & `Admin` / `Standard` status indicator in the sidebar.

### Security & Release Hardening
- Configured an explicit Content Security Policy (`csp`) in `src-tauri/tauri.conf.json`.
- Updated the GitHub Actions release workflow (`.github/workflows/release.yml`) to generate and publish `SHA256SUMS.txt` alongside MSI and NSIS installers.
- Updated `.gitignore` to exclude `.github/modernize/` local hook artifacts.

## [0.1.0] - 2026-12-07

### Added
- Initial Windows release with parallel disk scanner, Drive Overview, Storage Explorer, Treemap & Analytics, Declarative Smart Cleanup (`rules/cleanup_rules.yaml`), Two-Pass `blake3` Duplicate Finder, Supervised App Manager, Supervised Memory (RAM) Manager, Review Queue, Confirmation Modal, and JSONL Audit Log.

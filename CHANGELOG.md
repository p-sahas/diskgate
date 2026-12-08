# Changelog

All notable changes to DiskGate are documented in this file.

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

# DiskGate

> Inspect everything. Delete nothing without your sign-off.

**DiskGate** is an open-source, Windows-first disk analyzer, developer-cache cleaner, startup/application manager, and RAM utility built with **Tauri v2**, **Rust**, and **React**.

Every destructive operation follows a strict human-in-the-loop pipeline:

```text
Scan (Read-Only) -> Stage (Review Queue) -> Confirm (Explicit Modal) -> Execute & Audit (JSONL)
```

## Key Features
- **Fast Parallel Disk Scanner & Single-Folder Refresh:** Multithreaded Rust traversal with live progress streaming, cancellation, and fast subtree re-indexing (`Refresh`) that rolls deltas up to the scan root without rescanning the full drive.
- **Storage Explorer:** Drill down with browser-style Back/Forward navigation, inspect size rollups and Top 100 largest files, view Treemap & Extension/Age analytics, reveal any item in File Explorer, and multi-select (`Select All`, `Shift+Click` range, row click) to stage or delete directly.
- **Declarative Smart Cleanup:** YAML-driven rules (`rules/cleanup_rules.yaml`) targeting OS temp folders, browser caches, ML model caches, and developer packages/artifacts (`npm`, `pnpm`, `pip`, `uv`, `cargo`, `node_modules`, `.venv`, `venv`, `target`) with live scan progress, cancellation, explicit risk levels (`Safe`, `Review`, `Caution`), and multi-select staging.
- **Two-Pass Duplicate & Similar Files Finder:** Scan a folder, individual drive, or **All Local Drives** (with automatic OS/cache folder pruning) for byte-identical duplicates (`blake3`), perceptually similar images (Windows WIC 64-bit dHash), similar filenames/versions, and near-duplicate text/code files (64-bit SimHash), with one-click extra selection and range selection.
- **Supervised App Manager:** Inspect Win32 and MSIX/AppX applications, detect entries missing from disk (stale entries) with focus auto-refresh, run a guided sequential multi-app Uninstall Queue or batch stale-entry cleanup, and scan/clean leftover `AppData`/`ProgramData` directories.
- **Supervised Startup Manager:** View Windows `Run` registry keys (`HKCU` / `HKLM`) and Startup folders, detect missing targets, toggle enable/disable state via `StartupApproved`, remove stale entries individually or in batches with explicit confirmation, and delete selected Startup folder items.
- **Supervised Memory (RAM) Manager:** Live physical RAM and swap telemetry, grouped process monitor, safe Win32 working-set trimming (`EmptyWorkingSet`), supervised process termination with a critical-process denylist, and optional Administrator-only Standby List clearing.
- **Minimizable Execution & Pre-Flight Safeguards:**
  - Defaults strictly to moving files to the OS Recycle Bin (`trash`), with per-drive Recycle Bin capacity pre-flight warnings and one-click supervised **Retry Failed with Force Delete…** when items exceed Recycle Bin limits.
  - Opt-in **Force Delete (Permanent)** mode clears read-only/hidden/system attributes (`SetFileAttributesW`), deletes deep trees iteratively, and optionally schedules locked-file deletion on reboot (`MoveFileExW`), gated behind typing `DELETE` and a secondary checkbox.
  - Deletion modal can be minimized while running into a header progress pill and bottom-right floating progress card with completion notice.
  - Non-bypassable denylist blocks drive roots, critical Windows directories, user profile/shell roots, and unsafe symlinks/junctions (while supporting OneDrive placeholder folders), plus automatic pre-flight detection and a supervised **Git Repository Override** (and **Override & Retry .git Item(s)…**) for folders containing nested `.git` repos.
  - Every executed and blocked action is recorded in a local JSONL audit log (`%LOCALAPPDATA%\DiskGate\audit_log.jsonl`) with CSV/JSON export, alongside best-effort panic diagnostics in `%LOCALAPPDATA%\DiskGate\crash.log`.

## Download & Install (Windows)

Pre-built Windows x64 installers (`.msi` and `-setup.exe`) and `SHA256SUMS.txt` are published on [GitHub Releases](https://github.com/p-sahas/diskgate/releases). See [`CHANGELOG.md`](CHANGELOG.md) for release notes.

### Administrator Privileges (UAC)
Release builds embed an Administrator execution manifest (`requireAdministrator`) and prompt Windows UAC on launch. Elevation is needed so supervised cleanup of `Program Files`, machine-wide (`HKLM`) Uninstall/Startup registry keys, delete-on-reboot scheduling, and RAM Standby List clearing work without `Access is denied` errors.

### Windows SmartScreen & Checksum Verification
Because the GitHub Releases installers are currently **unsigned open-source binaries**, Microsoft Defender SmartScreen may show *"Windows protected your PC"* on a freshly downloaded `.exe` or `.msi`.

Before accepting SmartScreen (**More info** -> **Run anyway**), verify the installer's SHA-256 hash against the `SHA256SUMS.txt` attached to the release (or build directly from source):

```powershell
Get-FileHash .\DiskGate_0.3.0_x64-setup.exe -Algorithm SHA256
```

## Tech Stack
- **Desktop Runtime:** Tauri v2
- **Backend:** Rust (`rayon`, `jwalk`, `trash`, `sysinfo`, `blake3`, `winreg`, `windows`, `windows-sys`, `serde_yaml`, `thiserror`)
- **Frontend:** React, TypeScript (strict), Vite, Tailwind CSS

## Development Setup

### Prerequisites
- [Rust](https://rustup.rs/) (stable MSVC toolchain)
- Visual Studio 2022 Build Tools (Desktop development with C++)
- [Node.js](https://nodejs.org/) (LTS)
- Windows WebView2 Runtime (pre-installed on Windows 11)

### Run Locally
```powershell
npm install
npm run tauri dev
```

### Build Windows Installers
```powershell
npm run tauri build
```

### Run Verification Checks
```powershell
# Frontend typecheck & bundle
npm run build

# Backend linter & unit tests
cd src-tauri
cargo clippy --all-targets -- -D warnings
cargo test
```

## Contributing & Security
- See [`CONTRIBUTING.md`](CONTRIBUTING.md) for guidelines on contributing code or adding safe cleanup rules in `rules/cleanup_rules.yaml`.
- See [`SECURITY.md`](SECURITY.md) to responsibly report safety-guard bypasses or destructive bugs.

## License
Released under the [MIT License](LICENSE).

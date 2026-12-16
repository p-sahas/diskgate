# DiskGate

> Inspect everything. Delete nothing without your sign-off.

**DiskGate** is an open-source, Windows-first disk analyzer, developer-cache cleaner, startup/application manager, and RAM utility built with **Tauri v2**, **Rust**, and **React**.

Every destructive operation follows a strict human-in-the-loop pipeline:

```text
Scan (Read-Only) -> Stage (Review Queue) -> Confirm (Explicit Modal) -> Execute & Audit (JSONL)
```

## Key Features
- **Fast Parallel Disk Scanner & Single-Folder Refresh:** Multithreaded Rust traversal with live progress streaming, cancellation, and fast subtree re-indexing (`Refresh`) that rolls deltas up to the scan root without rescanning the full drive.
- **Storage Explorer & Growth Snapshots:** Drill down with browser-style Back/Forward navigation, inspect size rollups and Top 100 largest files, view Treemap & Extension/Age analytics, save read-only **Folder Growth Snapshots** to diff what grew/shrunk/appeared over time, reveal any item in File Explorer, use right-click context menus (`Ctrl+A` / `Delete`), and multi-select (`Select All`, `Shift+Click` range, row click).
- **Declarative Smart Cleanup (36 Rules + In-App Rule Toggles):** YAML-driven rules (`rules/cleanup_rules.yaml`) targeting OS temp folders, crash dumps, shader caches, browser caches, ML model weights (Hugging Face, PyTorch, Ollama, LM Studio), and developer packages/artifacts (`npm`, `pnpm`, `yarn`, `pip`, `uv`, `poetry`, `bun`, `deno`, `go`, `cargo`, `nuget`, `gradle`, `maven`, `composer`, `playwright`, `node_modules`, `.venv`, `venv`, `target`, `.vite`, `.angular`, `.next`, `.turbo`, `.pytest_cache`) with live scan progress, cancellation, per-rule enable/disable toggles, risk levels (`Safe`, `Review`, `Caution`), right-click menus, and multi-select staging.
- **Two-Pass Duplicate & Similar Files Finder:** Scan a folder, individual drive, or **All Local Drives** (with automatic OS/cache folder pruning) for byte-identical duplicates (`blake3`), perceptually similar images (Windows WIC 64-bit dHash), similar filenames/versions, and near-duplicate text/code files (64-bit SimHash), with global and per-group selection, range selection, and right-click menus.
- **Empty Folders & Broken Shortcuts Scanner:** Read-only scanner finding outermost non-protected empty folders across drives/folders and broken Windows `.lnk` shortcuts (parsed safely in pure Rust) pointing to missing local targets, routed strictly through the Review Queue & Confirmation Modal.
- **Supervised App Manager:** Inspect Win32 and MSIX/AppX applications, detect entries missing from disk (stale entries) with focus auto-refresh, run a guided sequential multi-app Uninstall Queue or batch stale-entry cleanup, and scan/clean leftover `AppData`/`ProgramData` directories.
- **Supervised Startup Manager:** View Windows `Run` registry keys (`HKCU` / `HKLM`) and Startup folders, detect missing targets, toggle enable/disable state via `StartupApproved`, remove stale entries individually or in batches with explicit confirmation, and delete selected Startup folder items.
- **Supervised Memory (RAM) Manager:** Live physical RAM and swap telemetry, grouped process monitor, safe Win32 working-set trimming (`EmptyWorkingSet`), supervised process termination with a critical-process denylist, and optional Administrator-only Standby List clearing.
- **Minimizable Execution, Pre-Flight Safeguards & Diagnostics:**
  - Defaults strictly to moving files to the OS Recycle Bin (`trash`), with per-drive Recycle Bin capacity pre-flight warnings and one-click supervised **Retry Failed with Force Delete…** when items exceed Recycle Bin limits.
  - Opt-in **Force Delete (Permanent)** mode clears read-only/hidden/system attributes (`SetFileAttributesW`), deletes deep trees iteratively, and optionally schedules locked-file deletion on reboot (`MoveFileExW`), gated behind typing `DELETE` and a secondary checkbox.
  - Deletion modal can be minimized while running into a header progress pill and bottom-right floating progress card with completion notice.
  - Non-bypassable denylist blocks drive roots, critical Windows directories, user profile/shell roots, and unsafe symlinks/junctions (while supporting OneDrive placeholder folders), plus automatic pre-flight detection and a supervised **Git Repository Override** (and **Override & Retry .git Item(s)…**) for folders containing nested `.git` repos.
  - Every executed and blocked action is recorded in a local JSONL audit log (`%LOCALAPPDATA%\DiskGate\audit_log.jsonl`) with CSV/JSON export, alongside an in-app **Diagnostics & Crash Log** viewer (`%LOCALAPPDATA%\DiskGate\crash.log`) and a strictly read-only sidebar **Check Updates** link.

## Distribution & User Trust (Windows)

Pre-built Windows x64 installers (`.msi` and `-setup.exe`) and `SHA256SUMS.txt` are published on [GitHub Releases](https://github.com/p-sahas/diskgate/releases). See [`CHANGELOG.md`](CHANGELOG.md) for release notes.

### Windows Package Manager (`winget`)
Once published on `microsoft/winget-pkgs`, users can install and upgrade DiskGate directly from PowerShell:
```powershell
winget install p-sahas.DiskGate
```
Maintainer setup after pushing a public `v1.0.0` release:
1. Submit the initial package manifest PR from your release `.msi`:
   ```powershell
   winget install Microsoft.WingetCreate
   wingetcreate new https://github.com/p-sahas/diskgate/releases/download/v1.0.0/DiskGate_1.0.0_x64_en-US.msi
   ```
2. After `microsoft/winget-pkgs` merges the initial PR, add a `public_repo` GitHub token as repository secret `WINGET_TOKEN` so [`.github/workflows/release.yml`](.github/workflows/release.yml) automatically submits Winget update PRs on every future `v*` tag.

### Administrator Privileges (UAC)
Release builds embed an Administrator execution manifest (`requireAdministrator`) and prompt Windows UAC on launch. Elevation is needed so supervised cleanup of `Program Files`, machine-wide (`HKLM`) Uninstall/Startup registry keys, delete-on-reboot scheduling, and RAM Standby List clearing work without `Access is denied` errors.

### Code Signing, Windows SmartScreen & Checksum Verification
Every installer built by GitHub Actions is accompanied by `SHA256SUMS.txt` so you can verify integrity before running it:

```powershell
Get-FileHash .\DiskGate_1.0.0_x64-setup.exe -Algorithm SHA256
```

Until an open-source Authenticode certificate (such as [SignPath Foundation](https://signpath.org/)) is attached to the release pipeline, Windows Defender SmartScreen may show *"Windows protected your PC"* on newly downloaded binaries (**More info** -> **Run anyway** after checking `SHA256SUMS.txt`). DiskGate includes a strictly **read-only** sidebar **Check Updates** control that queries GitHub Releases metadata and opens the official release page in your browser without downloading executables automatically.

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

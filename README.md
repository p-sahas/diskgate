# DiskGate

> Inspect everything. Delete nothing without your sign-off.

**DiskGate** is an open-source, Windows-first disk analyzer, developer-cache cleaner, and application manager built with **Tauri v2**, **Rust**, and **React**.

Unlike automated "PC optimizer" tools, DiskGate enforces a strict human-in-the-loop workflow:

```text
Scan (Read-Only) → Stage (Review Queue) → Confirm (Explicit Modal) → Execute (Recycle Bin) → Audit Log
```

## Key Features
- **Fast Parallel Disk Scanner:** Multithreaded Rust filesystem traversal with live progress streaming and cancellation.
- **Storage Explorer:** Drill down into folders, inspect size rollups, and locate the Top 100 largest files on any drive.
- **Declarative Smart Cleanup:** YAML-driven rules (`rules/cleanup_rules.yaml`) targeting OS temp files and heavy developer/ML caches (`node_modules`, Rust `target/`, `pip`, `npm`, Hugging Face hub cache) with explicit risk badges (`Safe`, `Review`, `Caution`).
- **Supervised App Manager:** Inspect installed Win32 and MSIX/AppX applications, launch native interactive uninstallers under your supervision, and review leftover directories before removal.
- **Supervised Memory (RAM) Manager:** Live physical RAM and swap telemetry with a grouped process monitor, safe Win32 working-set trimming (`EmptyWorkingSet`), supervised process termination protected by a hardcoded critical-process denylist, and optional Administrator-only Standby List clearing—every action explicitly confirmed and logged.
- **Hardcoded Safety Gate:** Every deletion passes through a non-bypassable Rust path guard blocking drive roots, critical Windows directories, user root folders, and `.git` repositories. Defaults to moving items to the OS Recycle Bin and records every action in a local JSONL audit log.

## Tech Stack
- **Desktop Runtime:** Tauri v2
- **Backend:** Rust (`jwalk`, `rayon`, `trash`, `sysinfo`, `serde_yaml`, `thiserror`)
- **Frontend:** React, TypeScript (strict), Vite, Tailwind CSS

## Development Setup

### Prerequisites
- [Rust](https://rustup.rs/) (stable toolchain)
- [Node.js](https://nodejs.org/) (LTS)
- Windows WebView2 Runtime (pre-installed on Windows 11)

### Run Locally
```bash
npm install
npm run tauri dev
```

### Run Verification Checks
```bash
# Backend checks & safety guard unit tests
cd src-tauri
cargo check
cargo test

# Frontend build check
cd ..
npm run build
```

## Roadmap
- [x] **Phase 1:** Tauri v2 scaffold, Rust safety gate + unit tests, parallel disk scanner, Drive Overview, Storage Explorer, Review Queue, Confirmation Modal, and Audit Log.
- [x] **Phase 2:** Declarative YAML rule engine (`rules/cleanup_rules.yaml`) and Smart Cleanup view.
- [x] **Phase 3:** Windows App Manager (Registry + AppX), supervised native uninstalls, and post-uninstall leftover scanner.
- [x] **Phase 4:** Supervised Memory (RAM) Manager (live RAM/swap telemetry + grouped process monitor, safe Win32 working-set trim, supervised process termination with system-process denylist, and optional Admin-only standby list clear).
- [x] **Phase 5:** Interactive Treemap/Sunburst visualization and two-pass `blake3` duplicate finder.

## Contributing & Security
- See [`CONTRIBUTING.md`](CONTRIBUTING.md) for guidelines on contributing code or adding new safe targets to `rules/cleanup_rules.yaml`.
- See [`SECURITY.md`](SECURITY.md) to responsibly report path-guard bypasses or destructive bugs.

## License
Released under the [MIT License](LICENSE).

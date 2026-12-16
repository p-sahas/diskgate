# Security Policy

DiskGate interacts directly with the local filesystem and application uninstallers. Safety and data integrity are treated as security-critical invariants.

## Reporting a Vulnerability or Safety Bypass

**Please do not open a public GitHub issue for security vulnerabilities or path-guard bypasses.**

Examples of high-priority reports include:
- Any bypass of the hardcoded Protected Path Denylist (`src-tauri/src/safety/guard.rs`).
- Symlink, NTFS junction, or directory-traversal bugs that allow deletion outside an approved target.
- Any code path that triggers deletion or uninstallation without explicit user confirmation.
- Command injection when invoking native application uninstallers (`UninstallString`).
- Sensitive user path or machine data leakage.

### How to Report
Please report vulnerabilities privately via GitHub Security Advisories on the repository (`Security` → `Advisories` → `Report a vulnerability`) or by emailing `eap.sahas@gmail.com` with:
1. A clear description of the issue and affected module/file.
2. Minimal reproduction steps (using safe dummy directories/files).
3. Your OS version and DiskGate commit/version.

## Safety Design Principles
- **No silent/automatic deletion:** Every destructive action must pass through the Review Queue and explicit Confirmation Modal.
- **Soft delete by default:** Deletions route through the OS Recycle Bin (`trash` crate) rather than permanent unlinking.
- **Defense in depth:** Path canonicalization, junction checks, denylist enforcement, and external URL allowlisting (`https://github.com/p-sahas/diskgate`) happen in the Rust backend regardless of frontend state.
- **Local telemetry only:** Audit logs (`%LOCALAPPDATA%\DiskGate\audit_log.jsonl`), scan snapshots (`snapshots.json`), and crash diagnostics (`crash.log`) stay strictly local on the user's machine. The optional read-only update check fetches public release metadata from `https://api.github.com/repos/p-sahas/diskgate/releases/latest` only when clicked by the user.

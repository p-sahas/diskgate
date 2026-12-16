import type { UpdateCheckResult } from "../types/diskgate";

const GITHUB_LATEST_RELEASE_API =
  "https://api.github.com/repos/p-sahas/diskgate/releases/latest";
const GITHUB_RELEASES_FALLBACK_URL =
  "https://github.com/p-sahas/diskgate/releases";

function parseSemverTuple(raw: string): [number, number, number] {
  const clean = raw.trim().replace(/^v/i, "").split("-")[0] ?? "";
  const parts = clean.split(".");
  const major = Number.parseInt(parts[0] ?? "0", 10) || 0;
  const minor = Number.parseInt(parts[1] ?? "0", 10) || 0;
  const patch = Number.parseInt(parts[2] ?? "0", 10) || 0;
  return [major, minor, patch];
}

export function compareSemver(a: string, b: string): number {
  const [aMaj, aMin, aPat] = parseSemverTuple(a);
  const [bMaj, bMin, bPat] = parseSemverTuple(b);
  if (aMaj !== bMaj) return aMaj > bMaj ? 1 : -1;
  if (aMin !== bMin) return aMin > bMin ? 1 : -1;
  if (aPat !== bPat) return aPat > bPat ? 1 : -1;
  return 0;
}

export async function checkForUpdates(
  currentVersion: string
): Promise<UpdateCheckResult> {
  const res = await fetch(GITHUB_LATEST_RELEASE_API, {
    headers: {
      Accept: "application/vnd.github+json",
    },
  });

  if (res.status === 404) {
    return {
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      releaseUrl: GITHUB_RELEASES_FALLBACK_URL,
      publishedAt: null,
    };
  }

  if (!res.ok) {
    throw new Error(`Update check returned HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    tag_name?: unknown;
    html_url?: unknown;
    published_at?: unknown;
  };

  const tagRaw =
    typeof data.tag_name === "string" && data.tag_name.trim()
      ? data.tag_name.trim()
      : currentVersion;
  const latestVersion = tagRaw.replace(/^v/i, "");
  const releaseUrl =
    typeof data.html_url === "string" &&
    data.html_url.startsWith("https://github.com/p-sahas/diskgate")
      ? data.html_url
      : GITHUB_RELEASES_FALLBACK_URL;
  const publishedAt =
    typeof data.published_at === "string" ? data.published_at : null;

  return {
    currentVersion,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    releaseUrl,
    publishedAt,
  };
}

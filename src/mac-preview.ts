export const hubPage = "https://posthog.github.io/hedge/#start";

export const getShUrl = "https://raw.githubusercontent.com/PostHog/hedge/main/get.sh";

export const macPreviewInstall = `curl -fsSL ${getShUrl} | HEDGE_MAC_PREVIEW=1 sh`;

export const hedgeOnMac = `Hedge on a Mac is a preview, and its main path is a cloud hub: ${hubPage}. To repair Hedge on this Mac, run: ${macPreviewInstall}`;

export const getShOn = (platform: NodeJS.Platform, words = "") => `get.sh${words}${platform === "darwin" ? " with HEDGE_MAC_PREVIEW=1" : ""}`;

export const noProfile = (platform: NodeJS.Platform, other: string) => `no profile on this machine. Run ${platform === "darwin" ? "hedge setup" : "get.sh"}, or ${other}.`;

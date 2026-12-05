export const userScopes = ["channels:history", "channels:read", "groups:history", "groups:read", "im:history", "mpim:history", "reactions:read", "reactions:write", "chat:write", "users:read"];

export function slackAppManifest(routerUrl: string) {
  const base = URL.parse(routerUrl.trim());
  if (base?.protocol !== "https:" || base.pathname !== "/" || base.search || base.hash) throw new Error("the router URL must be an https origin, such as https://router.example");
  return {
    display_information: { name: "Hedge", description: "Passes your Slack reactions and mentions to your own Hedge hub." },
    features: { bot_user: { display_name: "Hedge", always_online: false } },
    oauth_config: {
      redirect_urls: [new URL("/slack/oauth/callback", base).href],
      scopes: { bot: ["app_mentions:read"], user: userScopes },
    },
    settings: {
      event_subscriptions: { request_url: new URL("/slack/events", base).href, bot_events: ["app_mention"], user_events: ["reaction_added"] },
      interactivity: { is_enabled: false },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(slackAppManifest(process.argv[2] ?? ""), null, 2));
  } catch (error) {
    console.error(`usage: bun manifest.ts https://<router host>: ${(error as Error).message}`);
    process.exit(1);
  }
}

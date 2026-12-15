import { slackEvents } from "./events.ts";
import { sharedUserScopes } from "./scopes.ts";
import { allowCallback, broadcastReplyCallback, shortcutCallback } from "./shortcuts.ts";

function slackAppManifest(routerUrl: string) {
  const input = routerUrl.trim();
  const label = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
  const dnsOrigin = new RegExp(`^https://(?:${label}\\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?(?::[0-9]+)?/?$`, "i");
  const base = dnsOrigin.test(input) ? URL.parse(input) : null;
  if (base?.protocol !== "https:" || base.port === "0" || base.hostname.length > 253 || base.hostname.split(".").some((part) => part.length > 63)) throw new Error("the router URL must be an https origin, such as https://router.example, with a DNS name and an optional port");
  return {
    display_information: { name: "Hedge", description: "Passes your Slack reactions and mentions to your own Hedge hub." },
    features: {
      bot_user: { display_name: "Hedge", always_online: false },
      app_home: { home_tab_enabled: true, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      shortcuts: [
        { name: "Send to Hedge thread", type: "message", callback_id: shortcutCallback, description: "Send this message and its thread to an open T3 Code thread." },
        { name: "Send reply to channel", type: "message", callback_id: broadcastReplyCallback, description: "Send a reply your Hedge posted in this thread to the channel too." },
        { name: "Allow Hedge to post here", type: "message", callback_id: allowCallback, description: "Let an open Hedge thread post here for 25 hours" },
      ],
    },
    oauth_config: {
      redirect_urls: [`${base.origin}/slack/oauth/callback`],
      scopes: { bot: ["app_mentions:read", "commands", "im:history", "reactions:read", "reactions:write", "chat:write"], user: sharedUserScopes },
    },
    settings: {
      event_subscriptions: { request_url: `${base.origin}/slack/events`, bot_events: [...slackEvents.bot, "app_home_opened", "channel_id_changed", "message.im"], user_events: slackEvents.user },
      interactivity: { is_enabled: true, request_url: `${base.origin}/slack/interactions`, message_menu_options_url: `${base.origin}/slack/interactions` },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

try {
  console.log(JSON.stringify(slackAppManifest(process.argv[2] ?? ""), null, 2));
} catch (error) {
  console.error(`usage: bun manifest.ts https://<router host>: ${(error as Error).message}`);
  process.exit(1);
}

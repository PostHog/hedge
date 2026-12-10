import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const run = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "manifest.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
  return { exit: await child.exited, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
};

describe("the Slack app manifest", () => {
  test("points Slack's events and the sign-in redirect at the router's origin", async () => {
    const { exit, stdout } = await run("https://router.example/");
    expect(exit).toBe(0);
    const manifest = JSON.parse(stdout);
    expect(manifest.settings.event_subscriptions.request_url).toBe("https://router.example/slack/events");
    expect(manifest.oauth_config.redirect_urls).toEqual(["https://router.example/slack/oauth/callback"]);
  });

  test("takes a mention, an App Home visit, a channel ID change and app DMs as bot events and a reaction as a user event, with the bot's write scopes, the user scopes a person grants and no socket mode", async () => {
    const { settings, oauth_config, features } = JSON.parse((await run("https://router.example")).stdout);
    expect([settings.event_subscriptions.bot_events, settings.event_subscriptions.user_events]).toEqual([["app_mention", "app_home_opened", "channel_id_changed", "message.im"], ["reaction_added"]]);
    expect(oauth_config.scopes.bot).toEqual(["app_mentions:read", "commands", "im:history", "reactions:read", "reactions:write", "chat:write"]);
    expect(features.app_home).toEqual({ home_tab_enabled: true, messages_tab_enabled: true, messages_tab_read_only_enabled: false });
    expect(settings.interactivity).toEqual({ is_enabled: true, request_url: "https://router.example/slack/interactions", message_menu_options_url: "https://router.example/slack/interactions" });
    expect(oauth_config.scopes.user).toEqual(["reactions:read"]);
    expect(settings.socket_mode_enabled).toBe(false);
  });

  test("offers three message shortcuts and no slash command, within Slack's name, description and callback limits", async () => {
    const { features, oauth_config } = JSON.parse((await run("https://router.example")).stdout);
    expect(features.shortcuts).toEqual([
      { name: "Send to Hedge thread", type: "message", callback_id: "hedge_route_to_thread", description: "Send this message and its thread to an open T3 Code thread." },
      { name: "Send reply to channel", type: "message", callback_id: "hedge_broadcast_reply", description: "Send a reply your Hedge posted in this thread to the channel too." },
      { name: "Allow Hedge to post here", type: "message", callback_id: "hedge_allow_thread", description: "Let an open Hedge thread post here for 25 hours" },
    ]);
    expect(features.shortcuts[2].name).toHaveLength(24);
    expect(features.slash_commands).toBeUndefined();
    for (const shortcut of features.shortcuts as { name: string; description: string; callback_id: string }[]) {
      expect(shortcut.name.length).toBeLessThanOrEqual(24);
      expect(shortcut.description.length).toBeLessThanOrEqual(150);
      expect(shortcut.callback_id.length).toBeLessThanOrEqual(255);
    }
    expect(oauth_config.scopes.bot).toEqual(["app_mentions:read", "commands", "im:history", "reactions:read", "reactions:write", "chat:write"]);
  });

  test.each([["https://ROUTER.example"], ["https://router.example:443"], ["https://router.example:443/"], ["https://xn--router-9ya.example"], [`https://${"a".repeat(63)}.example`], [`https://${[63, 63, 63, 53].map((length) => "a".repeat(length)).join(".")}.example`]])("takes %p as its origin", async (url) => {
    const { exit, stdout } = await run(url);
    expect(exit).toBe(0);
    expect(JSON.parse(stdout).settings.event_subscriptions.request_url).toBe(`${new URL(url).origin}/slack/events`);
  });

  test.each([[[]], [["http://router.example"]], [["https://router.example/?a=1"]], [["https://router.example/#a"]], [["https://example.org/router"]], [["router.example"]], [["https://user:password@router.example"]], [["https://user@router.example"]], [["https://router.example/prefix/.."]], [["https://router.example/."]], [["https://router.example\\.."]], [["https://router.example\\prefix"]], [["https://router.example:8\n443"]], [["https://router.example:8\t443"]], [["https://router.example:8\r443"]], [["https://router\t.example"]], [["https://router.example\u3002test"]], [["https://router%2eexample"]], [["https://router example"]], [["https://[::1]"]], [["https://router..example"]], [["https://.router.example"]], [["https://router.example."]], [["https://-router.example"]], [["https://router-.example"]], [["https://router"]], [["https://router.example:0"]], [["https://127.0.0.1"]], [["https://1.2.3"]], [["https://röuter.example"]], [[`https://${"a".repeat(64)}.example`]], [[`https://${[63, 63, 63, 54].map((length) => "a".repeat(length)).join(".")}.example`]]])("refuses %p and says how to call it", async (args) => {
    const { exit, stdout, stderr } = await run(...args);
    expect([exit, stdout]).toEqual([1, ""]);
    expect(stderr).toStartWith("usage: bun manifest.ts https://<router host>");
  });
});

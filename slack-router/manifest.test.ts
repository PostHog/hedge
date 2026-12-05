import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { routedTypes } from "./events.ts";
import { slackAppManifest, userScopes } from "./manifest.ts";

const run = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "manifest.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
  return { exit: await child.exited, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
};

describe("the Slack app manifest", () => {
  test("points Slack's events and the sign-in redirect at the router", () => {
    const manifest = slackAppManifest("https://router.example");
    expect(manifest.settings.event_subscriptions.request_url).toBe("https://router.example/slack/events");
    expect(manifest.oauth_config.redirect_urls).toEqual(["https://router.example/slack/oauth/callback"]);
  });

  test("takes a mention as a bot event and a reaction as a user event, with the user scopes a person grants", () => {
    const { settings, oauth_config } = slackAppManifest("https://router.example/");
    expect([settings.event_subscriptions.bot_events, settings.event_subscriptions.user_events]).toEqual([["app_mention"], ["reaction_added"]]);
    expect(oauth_config.scopes).toEqual({ bot: ["app_mentions:read"], user: userScopes });
    expect(settings.socket_mode_enabled).toBe(false);
  });

  test("the events it subscribes to are the ones the router routes", () => {
    const { bot_events, user_events } = slackAppManifest("https://router.example").settings.event_subscriptions;
    expect([...bot_events, ...user_events].sort()).toEqual([...routedTypes].sort());
  });

  test("prints the manifest as JSON for the router URL it gets", async () => {
    const { exit, stdout } = await run("https://router.example");
    expect(exit).toBe(0);
    expect(JSON.parse(stdout)).toEqual(slackAppManifest("https://router.example"));
  });

  test.each([[[]], [["http://router.example"]], [["https://router.example/?a=1"]], [["https://example.org/router"]], [["router.example"]], [["https://user:password@router.example"]], [["https://user@router.example"]]])("refuses %p and says how to call it", async (args) => {
    const { exit, stdout, stderr } = await run(...args);
    expect([exit, stdout]).toEqual([1, ""]);
    expect(stderr).toStartWith("usage: bun manifest.ts https://<router host>");
  });
});

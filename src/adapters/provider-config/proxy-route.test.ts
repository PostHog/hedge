import { expect, test } from "bun:test";
import { loopbackBypass } from "./proxy-route.ts";

const loopback = "127.0.0.1,localhost";

test.each([
  ["no exceptions set", {}, loopback],
  ["only NO_PROXY", { NO_PROXY: "example.invalid" }, `example.invalid,${loopback}`],
  ["only no_proxy", { no_proxy: "example.invalid" }, `example.invalid,${loopback}`],
  ["an empty NO_PROXY that hides no_proxy from Codex", { NO_PROXY: "", no_proxy: "example.invalid" }, `example.invalid,${loopback}`],
  ["both spellings, with spaces, blanks and repeats", { NO_PROXY: "a.invalid,b.invalid", no_proxy: " b.invalid , ,c.invalid" }, `a.invalid,b.invalid,c.invalid,${loopback}`],
  ["loopback already listed", { NO_PROXY: "localhost,127.0.0.1" }, "localhost,127.0.0.1"],
  ["a wildcard", { no_proxy: "*" }, `*,${loopback}`],
])("sets both proxy exception spellings to loopback and the entries already there: %s", (_, env, exceptions) => {
  expect(loopbackBypass(env)).toEqual({ NO_PROXY: exceptions, no_proxy: exceptions });
});

import { expect, test } from "bun:test";
test("probe: fails on the first attempt only", () => expect(process.env.GITHUB_RUN_ATTEMPT).not.toBe("1"));

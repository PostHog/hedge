import { describe, expect, test } from "bun:test";
import { couldBeCode, isSameCode, pairingCode, trimmedCode } from "./code.ts";

const flipCase = (code: string) => [...code].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join("");

describe("pairing code", () => {
  test("is one 32-character base64url token with 192 random bits, new for every sign-in", () => {
    const codes = Array.from({ length: 2000 }, pairingCode);
    expect(codes.filter((code) => !/^[A-Za-z0-9_-]{32}$/.test(code))).toEqual([]);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.map((code) => Buffer.from(code, "base64url").length)).toEqual(codes.map(() => 24));
    expect(new Set(codes.join("")).size).toBe(64);
  });

  test("takes back the code from the page as pasted, with spaces and line breaks around it", () => {
    const code = pairingCode();
    for (const pasted of [code, ` ${code}`, `${code}\n`, `\r\n\t${code} \r\n`]) {
      expect([pasted, trimmedCode(pasted), couldBeCode(trimmedCode(pasted)), isSameCode(code, pasted)]).toEqual([pasted, code, true, true]);
    }
  });

  test("keeps case, so a code with its case changed does not match", () => {
    const code = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    expect([isSameCode(code, code), isSameCode(code, flipCase(code)), isSameCode(code, code.toLowerCase()), isSameCode(code, code.toUpperCase())]).toEqual([true, false, false, false]);
    expect(trimmedCode(` ${code} `)).toBe(code);
  });

  test("refuses text without the shape of a code before it goes to the router", () => {
    const code = pairingCode();
    const refused = ["", code.slice(1), `${code}A`, `${code.slice(0, 16)} ${code.slice(16)}`, `${code.slice(0, 31)}=`, `${code.slice(0, 31)}+`, `${code.slice(0, 31)}/`, `${code.slice(0, 31)}é`, "acid acorn actor adapt agent alarm", `xoxp-${code}`];
    expect(refused.filter((text) => couldBeCode(trimmedCode(text)))).toEqual([]);
    expect(refused.filter((text) => isSameCode(code, text))).toEqual([]);
  });

  test("matches no other code, and no code that differs in one character", () => {
    const code = pairingCode();
    const oneOff = `${code.slice(0, 31)}${code.endsWith("A") ? "B" : "A"}`;
    expect([isSameCode(code, pairingCode()), isSameCode(code, oneOff), isSameCode(oneOff, code)]).toEqual([false, false, false]);
  });

  test("never matches when the expected code has no code's shape, even against itself", () => {
    expect(["", "short", "acid acorn actor adapt agent alarm"].filter((expected) => isSameCode(expected, expected))).toEqual([]);
  });
});

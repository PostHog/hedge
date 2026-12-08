import { describe, expect, test } from "bun:test";
import { codePrefix, couldBeCode, isSameCode, pairingCode, trimmedCode } from "./code.ts";

const flipCase = (code: string) => [...code].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join("");
const randomPart = (code: string) => code.slice(codePrefix.length);

describe("pairing code", () => {
  test("is hsp_ and one 32-character base64url token with 192 random bits, new for every sign-in", () => {
    const codes = Array.from({ length: 2000 }, pairingCode);
    expect(codePrefix).toBe("hsp_");
    expect(codes.filter((code) => !/^hsp_[A-Za-z0-9_-]{32}$/.test(code))).toEqual([]);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.map((code) => Buffer.from(randomPart(code), "base64url").length)).toEqual(codes.map(() => 24));
    expect(new Set(codes.map(randomPart).join("")).size).toBe(64);
  });

  test("takes back the code from the page as pasted, with spaces and line breaks around it", () => {
    const code = pairingCode();
    for (const pasted of [code, ` ${code}`, `${code}\n`, `\r\n\t${code} \r\n`]) {
      expect([pasted, trimmedCode(pasted), couldBeCode(trimmedCode(pasted)), isSameCode(code, pasted)]).toEqual([pasted, code, true, true]);
    }
  });

  test("keeps case, also of the prefix, so a code with its case changed does not match", () => {
    const code = "hsp_AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const upperPrefix = `HSP_${randomPart(code)}`;
    expect([isSameCode(code, code), isSameCode(code, flipCase(code)), isSameCode(code, code.toLowerCase()), isSameCode(code, code.toUpperCase()), isSameCode(code, upperPrefix)]).toEqual([true, false, false, false, false]);
    expect([couldBeCode(upperPrefix), couldBeCode(code.toUpperCase())]).toEqual([false, false]);
    expect(trimmedCode(` ${code} `)).toBe(code);
  });

  test("refuses text without the shape of a code before it goes to the router", () => {
    const code = pairingCode();
    const random = randomPart(code);
    const refused = [
      "",
      random,
      "0123456789abcdef0123456789abcdef",
      `HSP_${random}`,
      `abc_${random}`,
      `hsp-${random}`,
      `hsp${random}`,
      `hsp_hsp_${random}`,
      code.slice(1),
      code.slice(0, -1),
      `${code}A`,
      `${code.slice(0, 20)} ${code.slice(20)}`,
      `hsp_ ${random}`,
      `${code.slice(0, 35)}=`,
      `${code.slice(0, 35)}+`,
      `${code.slice(0, 35)}/`,
      `${code.slice(0, 35)}é`,
      `\u{FF48}sp_${random}`,
      "acid acorn actor adapt agent alarm",
      `xoxp-${code}`,
    ];
    expect(refused.filter((text) => couldBeCode(trimmedCode(text)))).toEqual([]);
    expect(refused.filter((text) => isSameCode(code, text))).toEqual([]);
  });

  test("matches no other code, and no code that differs in one character", () => {
    const code = pairingCode();
    const oneOff = `${code.slice(0, 35)}${code.endsWith("A") ? "B" : "A"}`;
    expect([isSameCode(code, pairingCode()), isSameCode(code, oneOff), isSameCode(oneOff, code)]).toEqual([false, false, false]);
  });

  test("never matches when the expected code has no code's shape, even against itself", () => {
    expect(["", "short", "0123456789abcdef0123456789abcdef", "acid acorn actor adapt agent alarm"].filter((expected) => isSameCode(expected, expected))).toEqual([]);
  });
});

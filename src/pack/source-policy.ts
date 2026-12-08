import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { inflateSync } from "node:zlib";
import { engineSettings, packName, parseManifest, sourceName } from "./manifest.ts";
import { isT3Slug } from "./t3-slug.ts";
import type { PackManifest } from "./types.ts";

export type FileMode = "100644" | "100755";
export type TreeEntry = { path: string; mode: string; size: number };
export type SourceFile = { path: string; mode: FileMode; bytes: Uint8Array };
export type TextFile = { path: string; text: string; size: number };
export type ImageFormat = "png" | "gif" | "webp" | "jpeg";
export type ImageFile = { path: string; format: ImageFormat; width: number; height: number; size: number; bytes: Uint8Array };
export type AuditChunk = { paths: string[]; textBytes: number; images: number };
export type Capability = "content-only" | "executable";
export type SourceLayout = "pack" | "skills-only";
export type PackItem = { pack: string; id: string };
export type CharacterFinding = { path: string; line: number; codepoint: string };

export type CapabilityCard = {
  capability: Capability;
  filesTargets: Array<{ pack: string; path: string; target: string }>;
  configKeys: Array<{ pack: string; provider: string; key: string }>;
  commandFiles: string[];
  jobs: PackItem[];
  steps: PackItem[];
  checks: PackItem[];
  human: PackItem[];
  t3ProjectScripts: PackItem[];
  codexRules: Array<{ pack: string; path: string }>;
  offeredSkills: string[];
  linkedSkills: string[];
  skillCollisions: string[];
  requiredSkills: string[];
  externalUrls: string[];
  externalDomains: string[];
  bidiOrZeroWidthFindings: CharacterFinding[];
  warnings: string[];
};

export type StaticInspection =
  | { outcome: "ok"; card: CapabilityCard; chunks: AuditChunk[]; packs: PackManifest[]; textFiles: TextFile[]; imageFiles: ImageFile[]; layout: SourceLayout }
  | { outcome: "refused"; reasons: string[] };

export type InspectOptions = { existingSkills?: ReadonlySet<string> };

const kb = 1024;
export const sourceLimits = {
  files: 200,
  textFileBytes: 64 * kb,
  totalTextBytes: 1500 * kb,
  images: 10,
  imageBytes: 512 * kb,
  totalImageBytes: 2 * kb * kb,
  imagePixels: 4_000_000,
  chunkTextBytes: 150 * kb,
  chunkImages: 2,
  chunks: 10,
};

export function normalizeRepoKey(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  const github =
    trimmed.match(/^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?$/i)?.[1] ??
    (/^[\w.-]+\/[\w.-]+$/.test(trimmed) ? trimmed.replace(/\.git$/i, "") : undefined);
  return github ? `github:${github.toLowerCase()}` : trimmed.startsWith("/") ? trimmed : trimmed.replace(/\.git$/, "");
}

export function fetchDestination(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  const key = normalizeRepoKey(trimmed);
  if (key.startsWith("github:")) return key;
  if (/^(?:https?|ssh):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const user = parsed.protocol.toLowerCase() === "ssh:" && parsed.username ? `${parsed.username}@` : "";
      return `${parsed.protocol.toLowerCase()}//${user}${parsed.host.toLowerCase()}${parsed.pathname}${parsed.search}`;
    } catch {
      return trimmed.replace(/^((?:https?|ssh):\/\/)[^\s/?#]*@/i, "$1");
    }
  }
  const scp = trimmed.match(/^([^@\s:/]+@)?([^:\s/]+):(.+)$/);
  return scp ? `${scp[1] ?? ""}${scp[2]!.toLowerCase()}:${scp[3]}` : trimmed;
}

export const fetchedAsNamed = (repo: string) => validateRemoteRepo(repo).ok || (isAbsolute(repo) && !/\s/.test(repo) && normalize(repo) === repo);

export const repoHash = (repoKey: string) => createHash("sha256").update(repoKey).digest("hex");

export const isFullCommitSha = (ref: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref);

const urlName = "[A-Za-z0-9_][A-Za-z0-9._-]*";
const hostName = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*";
const repoPath = `${urlName}(?:/${urlName})*`;
const remoteForms = [
  new RegExp(`^${urlName}/${urlName}$`),
  new RegExp(`^https://${hostName}(?::[0-9]{1,5})?/${repoPath}$`),
  new RegExp(`^ssh://(?:${urlName}@)?${hostName}(?::[0-9]{1,5})?/${repoPath}$`),
  new RegExp(`^${urlName}@${hostName}:${repoPath}$`),
];

export function validateRemoteRepo(repo: string): { ok: true; url: string; repoKey: string } | { ok: false; reason: string } {
  if (!remoteForms.some((form) => form.test(repo))) return { ok: false, reason: `${JSON.stringify(repo)} is not owner/repo, an https:// or ssh:// URL, or user@host:path` };
  if (repo.split(/[/:]/).some((segment) => segment === "." || segment === "..")) return { ok: false, reason: `${JSON.stringify(repo)} has a . or .. segment` };
  const url = remoteForms[0]!.test(repo) ? `https://github.com/${repo}.git` : repo;
  return { ok: true, url, repoKey: normalizeRepoKey(repo) };
}

export const allowedThirdPartyManifestFields = ["schema", "name", "title", "summary", "day", "cost", "risk", "requires", "instructions", "guides", "skills", "config", "settings", "workflows", "jobs", "human", "steps", "checks", "files", "codexRules", "t3ProjectScripts", "subcommands"] as const;
const contentOnlyFields = new Set(["schema", "name", "title", "summary", "day", "cost", "risk", "requires", "instructions", "guides", "skills", "workflows", "settings"]);
const hookEvent = /^[A-Za-z][A-Za-z0-9]*$/;
const pathSegment = /^[A-Za-z0-9._@+,=~()-]+(?: [A-Za-z0-9._@+,=~()-]+)*$/;

const maxPathLength = 255;
const maxPathDepth = 16;

function pathProblem(path: string): string | undefined {
  const shown = JSON.stringify(path);
  if (path === "") return "an empty path";
  if (path.startsWith("/")) return `${shown} is an absolute path`;
  if (path.includes("\\")) return `${shown} has a backslash`;
  if (/[\u0000-\u001f\u007f]/.test(path)) return `${shown} has a control character`;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return `${shown} is not a normalized relative path`;
  if (segments.some((segment) => segment.toLowerCase() === ".git")) return `${shown} has a .git segment`;
  if (path.length > maxPathLength || segments.length - 1 > maxPathDepth) return `${shown} is longer than ${maxPathLength} characters or deeper than ${maxPathDepth} folders`;
  if (!segments.every((segment) => pathSegment.test(segment))) return `${shown} has characters outside letters, digits, and . _ @ + , = ~ ( ) - and single spaces`;
  return undefined;
}

export function isAllowedThirdPartyTarget(pack: string, target: string): boolean {
  if (!packName.test(pack) || pathProblem(target)) return false;
  const segments = target.split("/");
  const under = (...root: string[]) => segments.length > root.length && root.every((segment, index) => segments[index] === segment);
  if (under(".config", "hedge", "packs", pack) || under(".local", "share", "hedge", "packs", pack)) return true;
  if (under(".config", "hedge", "hooks") && segments.length >= 5) return hookEvent.test(segments[3]!);
  return under(".config", "hedge", "mcp-gateway", "upstreams");
}

export function isAllowedThirdPartyConfigKey(provider: string, key: string): boolean {
  const [field, name, ...rest] = key.split(".");
  if (rest.length || !isT3Slug(name)) return false;
  if (provider === "claude") return field === "mcpServers";
  if (provider === "codex") return field === "mcp_servers";
  return provider === "t3" && field === "providerInstances";
}

const imageFormats: Record<string, ImageFormat> = { ".png": "png", ".gif": "gif", ".webp": "webp", ".jpg": "jpeg", ".jpeg": "jpeg" };
const extension = (path: string) => path.slice(path.lastIndexOf("/") + 1).match(/(\.[^.]+)$/)?.[1]?.toLowerCase() ?? "";
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const isImagePath = (path: string) => extension(path) in imageFormats;

function modeProblem(entry: Omit<TreeEntry, "size">) {
  if (entry.mode === "100644" || entry.mode === "100755") return undefined;
  const kind = entry.mode === "120000" ? "a symbolic link" : entry.mode === "160000" ? "a submodule" : "not a regular file";
  return `${entry.path} has mode ${entry.mode}, ${kind}: only regular files (100644, 100755) are allowed`;
}

const reservedNames = new Map(["packs", "skills", "commands", "pack.json", "SKILL.md"].map((name) => [name.toLowerCase(), name]));

function nameProblem(path: string) {
  if (path.toLowerCase().startsWith("packs/") && basename(path).toLowerCase() === "pack.ts") return `${path} is a pack.ts: third-party packs use pack.json only`;
  for (const segment of path.split("/")) {
    const reserved = reservedNames.get(segment.toLowerCase());
    if (reserved !== undefined && segment !== reserved) return `${path} must spell ${segment} as ${reserved} exactly`;
  }
  return undefined;
}

export function validateTreeLayout(entries: ReadonlyArray<Omit<TreeEntry, "size">>): string[] {
  if (entries.length > sourceLimits.files) return [`the source has ${entries.length} files, over the limit of ${sourceLimits.files} files`];
  const problems: string[] = [];
  const files = new Map<string, string>();
  const folders = new Map<string, string>();
  for (const entry of entries) {
    const problem = pathProblem(entry.path) ?? modeProblem(entry) ?? nameProblem(entry.path);
    if (problem) {
      problems.push(problem);
      continue;
    }
    const folded = entry.path.toLowerCase();
    const other = files.get(folded);
    if (other !== undefined) problems.push(`${entry.path} collides with ${other}`);
    else files.set(folded, entry.path);
    const segments = entry.path.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      const folder = segments.slice(0, depth).join("/");
      const spelled = folders.get(folder.toLowerCase());
      if (spelled === undefined) folders.set(folder.toLowerCase(), folder);
      else if (spelled !== folder) problems.push(`${entry.path} collides with the folder ${spelled}`);
    }
  }
  for (const [folded, folder] of folders) {
    const file = files.get(folded);
    if (file !== undefined) problems.push(`${file} collides with the folder ${folder}`);
  }
  return problems;
}

const isUnder = (folder: string) => (entry: { path: string }) => entry.path.toLowerCase().startsWith(`${folder}/`);
const isSetupGuide = (entry: { path: string }) => entry.path === "SETUP.md";

export function inspectedEntries<T extends { path: string }>(entries: ReadonlyArray<T>): T[] {
  return entries.some(isUnder("packs")) ? [...entries] : entries.filter((entry) => isUnder("skills")(entry) || isSetupGuide(entry));
}

export function validateTreeEntries(entries: ReadonlyArray<TreeEntry>): string[] {
  const problems = validateTreeLayout(entries);
  const images = entries.filter((entry) => isImagePath(entry.path));
  const texts = entries.filter((entry) => !isImagePath(entry.path));
  for (const image of images) if (!(image.size <= sourceLimits.imageBytes)) problems.push(`${image.path} is over the 512 KB image limit`);
  for (const file of texts) if (!(file.size <= sourceLimits.textFileBytes)) problems.push(`${file.path} is over the 64 KB file limit`);
  if (images.length > sourceLimits.images) problems.push(`the source has ${images.length} images, over the limit of 10 images`);
  if (sum(images) > sourceLimits.totalImageBytes) problems.push("the images are over the 2 MB total limit");
  if (sum(texts) > sourceLimits.totalTextBytes) problems.push("the text files are over the 1500 KB total limit");
  return problems;
}

const sum = (entries: TreeEntry[]) => entries.reduce((total, entry) => total + entry.size, 0);

type Bytes = Uint8Array;
type Dimensions = { width: number; height: number };
class ImageProblem extends Error {}

const be16 = (bytes: Bytes, at: number) => (bytes[at]! << 8) | bytes[at + 1]!;
const be32 = (bytes: Bytes, at: number) => ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;
const le16 = (bytes: Bytes, at: number) => bytes[at]! | (bytes[at + 1]! << 8);
const le24 = (bytes: Bytes, at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
const le32 = (bytes: Bytes, at: number) => (le24(bytes, at) | (bytes[at + 3]! << 24)) >>> 0;
const tag = (bytes: Bytes, at: number, length = 4) => String.fromCharCode(...bytes.subarray(at, at + length));

function need(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ImageProblem(message);
}

const pngFormats: Record<number, { channels: number; depths: readonly number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};
const adam7: Array<[number, number, number, number]> = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function pngExpectedBytes(width: number, height: number, interlace: number, bitsPerPixel: number) {
  const specs = interlace === 0 ? [[0, 0, 1, 1] as const] : adam7;
  let total = 0;
  for (const [x0, y0, dx, dy] of specs) {
    const pw = Math.ceil(Math.max(0, width - x0) / dx);
    const ph = Math.ceil(Math.max(0, height - y0) / dy);
    if (pw > 0 && ph > 0) total += ph * (1 + Math.ceil((pw * bitsPerPixel) / 8));
  }
  return total;
}

function pngSize(bytes: Bytes): Dimensions {
  need(bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, index) => bytes[index] === value), "has no PNG signature");
  let at = 8;
  let size: Dimensions | undefined;
  let bitDepth = 0;
  let channels = 0;
  let interlace = 0;
  let idatBytes = 0;
  const idats: Bytes[] = [];
  for (;;) {
    need(at + 12 <= bytes.length, "has a cut-off PNG chunk");
    const length = be32(bytes, at);
    const type = tag(bytes, at + 4);
    const data = at + 8;
    need(at + 12 + length <= bytes.length, "has a cut-off PNG chunk");
    if (!size) {
      need(type === "IHDR" && length === 13, "does not start with an IHDR chunk");
      size = { width: be32(bytes, data), height: be32(bytes, data + 4) };
      bitDepth = bytes[data + 8]!;
      const format = pngFormats[bytes[data + 9]!];
      interlace = bytes[data + 12]!;
      need(format !== undefined && format.depths.includes(bitDepth) && bytes[data + 10] === 0 && bytes[data + 11] === 0 && (interlace === 0 || interlace === 1), "has an invalid PNG header");
      channels = format!.channels;
      need(size.width > 0 && size.height > 0, "has no width or height");
      need(size.width * size.height <= sourceLimits.imagePixels, "is over the 4 megapixels image limit");
    }
    need(!["acTL", "fcTL", "fdAT"].includes(type), "is an animated PNG");
    if (type === "IDAT" && length > 0) {
      idats.push(bytes.subarray(data, data + length));
      idatBytes += length;
    }
    at += 12 + length;
    if (type === "IEND") {
      need(length === 0, "has a non-empty IEND chunk");
      break;
    }
  }
  need(at === bytes.length, "has data after its IEND chunk");
  need(idatBytes > 0, "has no IDAT image data");
  const expected = pngExpectedBytes(size!.width, size!.height, interlace, channels * bitDepth);
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idats), { maxOutputLength: expected + 1 });
  } catch {
    throw new ImageProblem("has invalid or oversized PNG image data");
  }
  need(inflated.length === expected, "has surplus or truncated PNG image data");
  return size!;
}

function gifSubBlocks(bytes: Bytes, at: number) {
  for (;;) {
    need(at < bytes.length, "has a cut-off GIF block");
    const length = bytes[at]!;
    at += 1 + length;
    if (length === 0) return at;
  }
}

function gifSize(bytes: Bytes): Dimensions {
  need(bytes.length >= 13 && ["GIF87a", "GIF89a"].includes(tag(bytes, 0, 6)), "has no GIF header");
  const size = { width: le16(bytes, 6), height: le16(bytes, 8) };
  const colorTable = (packed: number) => (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
  let at = 13 + colorTable(bytes[10]!);
  let images = 0;
  for (;;) {
    need(at < bytes.length, "has a cut-off GIF stream");
    const block = bytes[at]!;
    if (block === 0x3b) break;
    if (block === 0x21) {
      need(at + 2 <= bytes.length, "has a cut-off GIF extension");
      at = gifSubBlocks(bytes, at + 2);
    } else if (block === 0x2c) {
      images += 1;
      need(at + 11 <= bytes.length, "has a cut-off GIF image");
      const [left, top, width, height] = [le16(bytes, at + 1), le16(bytes, at + 3), le16(bytes, at + 5), le16(bytes, at + 7)];
      need(width > 0 && height > 0 && left + width <= size.width && top + height <= size.height, "has a frame outside its screen");
      const lzw = at + 10 + colorTable(bytes[at + 9]!);
      need(lzw + 1 < bytes.length, "has a cut-off GIF image");
      need(bytes[lzw]! >= 2 && bytes[lzw]! <= 8, "has an invalid GIF LZW code size");
      need(bytes[lzw + 1]! > 0, "has empty GIF image data");
      at = gifSubBlocks(bytes, lzw + 1);
    } else need(false, "has an unknown GIF block");
  }
  need(images === 1, "must hold exactly one frame");
  need(at + 1 === bytes.length, "has data after its GIF trailer");
  return size;
}

function webpSize(bytes: Bytes): Dimensions {
  need(bytes.length >= 12 && tag(bytes, 0) === "RIFF" && tag(bytes, 8) === "WEBP", "has no WebP header");
  need(le32(bytes, 4) + 8 === bytes.length, "has a RIFF size that does not match the file");
  let at = 12;
  let size: Dimensions | undefined;
  let bitstream = false;
  while (at < bytes.length) {
    need(at + 8 <= bytes.length, "has a cut-off WebP chunk");
    const type = tag(bytes, at);
    const length = le32(bytes, at + 4);
    const data = at + 8;
    need(data + length <= bytes.length, "has a cut-off WebP chunk");
    need(type !== "ANIM" && type !== "ANMF", "is an animated WebP");
    if (!size && type === "VP8X") {
      need(length >= 10, "has a short VP8X chunk");
      need((bytes[data]! & 0x02) === 0, "is an animated WebP");
      size = { width: 1 + le24(bytes, data + 4), height: 1 + le24(bytes, data + 7) };
    } else if (type === "VP8L") {
      need(!bitstream, "holds more than one image bitstream");
      need(length >= 5 && bytes[data] === 0x2f, "has a broken VP8L chunk");
      const bits = le32(bytes, data + 1);
      size ??= { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
      bitstream = true;
    } else if (type === "VP8 ") {
      need(!bitstream, "holds more than one image bitstream");
      need(length >= 10 && bytes[data + 3] === 0x9d && bytes[data + 4] === 0x01 && bytes[data + 5] === 0x2a, "has a broken VP8 chunk");
      size ??= { width: le16(bytes, data + 6) & 0x3fff, height: le16(bytes, data + 8) & 0x3fff };
      bitstream = true;
    }
    at = data + length + (length % 2);
  }
  need(at === bytes.length, "has a cut-off WebP chunk");
  need(size !== undefined && bitstream, "has no VP8 or VP8L image data");
  return size;
}

const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const standalone = (marker: number) => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);

function jpegSize(bytes: Bytes): Dimensions {
  need(bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8, "has no JPEG start marker");
  let at = 2;
  let size: Dimensions | undefined;
  let scanned = false;
  for (;;) {
    need(at < bytes.length && bytes[at] === 0xff, "has a broken JPEG marker");
    while (bytes[at] === 0xff) at += 1;
    need(at < bytes.length, "has a cut-off JPEG marker");
    const marker = bytes[at]!;
    at += 1;
    need(marker !== 0xd8, "holds a second JPEG image");
    if (marker === 0xd9) break;
    if (standalone(marker)) continue;
    need(at + 2 <= bytes.length, "has a cut-off JPEG segment");
    const length = be16(bytes, at);
    need(length >= 2 && at + length <= bytes.length, "has a cut-off JPEG segment");
    if (marker === 0xe2) need(tag(bytes, at + 2, 4) !== "MPF\u0000", "holds a multi-picture JPEG");
    if (startOfFrame.has(marker)) {
      need(!size, "has more than one JPEG frame");
      need(length >= 7, "has a short JPEG frame header");
      size = { width: be16(bytes, at + 5), height: be16(bytes, at + 3) };
    }
    at += length;
    if (marker === 0xda) {
      need(size !== undefined, "has a scan before its frame header");
      scanned = true;
      while (at + 1 < bytes.length && !(bytes[at] === 0xff && bytes[at + 1] !== 0x00 && !(bytes[at + 1]! >= 0xd0 && bytes[at + 1]! <= 0xd7))) at += 1;
    }
  }
  need(at === bytes.length, "has data after its JPEG end marker");
  need(size !== undefined && scanned, "has no JPEG frame header and scan");
  return size;
}

const measure: Record<ImageFormat, (bytes: Bytes) => Dimensions> = { png: pngSize, gif: gifSize, webp: webpSize, jpeg: jpegSize };

async function inspectImage(file: SourceFile): Promise<ImageFile | string> {
  const format = imageFormats[extension(file.path)]!;
  let size: Dimensions;
  try {
    size = measure[format](file.bytes);
  } catch (error) {
    if (error instanceof ImageProblem) return `${file.path} ${error.message}`;
    throw error;
  }
  if (!(size.width > 0 && size.height > 0)) return `${file.path} has no width or height`;
  if (size.width * size.height > sourceLimits.imagePixels) return `${file.path} is over the 4 megapixels image limit`;
  if (typeof Bun.Image !== "function") return `${file.path} needs Bun 1.4 or newer to verify raster images; run: bun upgrade`;
  try {
    const decoded = new Bun.Image(file.bytes);
    const meta = await decoded.metadata();
    if (meta.width !== size.width || meta.height !== size.height) return `${file.path} image dimensions do not match its header`;
    await decoded.resize(1, 1).png().bytes();
  } catch {
    return `${file.path} could not be decoded as a valid ${format.toUpperCase()} image`;
  }
  return { path: file.path, format, ...size, size: file.bytes.length, bytes: file.bytes };
}

function decodeText(file: SourceFile): TextFile | string {
  if (file.bytes.includes(0)) return `${file.path} has a NUL byte`;
  try {
    return { path: file.path, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes), size: file.bytes.length };
  } catch {
    return `${file.path} is not UTF-8 text`;
  }
}

const allowedAttribute = (name: string, assigned: boolean) => name.startsWith("linguist-") || name === "whitespace" || (!assigned && (name === "diff" || name === "merge"));

function attributeProblems(file: TextFile): string[] {
  const problems: string[] = [];
  file.text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const where = `${file.path} line ${index + 1}`;
    if (line.startsWith("[attr]")) return problems.push(`${where} defines an attribute macro`);
    const quoted = line.startsWith('"') ? line.indexOf('"', 1) : -1;
    if (line.startsWith('"') && quoted < 0) return problems.push(`${where} has an unclosed quote`);
    const rest = quoted >= 0 ? line.slice(quoted + 1) : line.replace(/^\S+/, "");
    for (const token of rest.trim().split(/\s+/).filter(Boolean)) {
      const name = token.replace(/^[-!]/, "").replace(/=.*$/, "");
      if (!allowedAttribute(name, token.includes("="))) problems.push(`${where} sets the attribute ${name}, and .gitattributes may set only linguist-*, whitespace, diff, and merge`);
    }
  });
  return problems;
}

type ManifestResult = { manifest: PackManifest } | { problems: string[] };

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasNoControl = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && !value.includes("\u0000");
const isEnvVarName = (value: unknown) => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
function parseEnvTemplate(body: string) {
  const sep = body.indexOf(":-");
  const name = sep < 0 ? body : body.slice(0, sep);
  const fallback = sep < 0 ? undefined : body.slice(sep + 2);
  if (!isEnvVarName(name) || (fallback !== undefined && (fallback.includes("${") || fallback.includes("}") || /\s/.test(fallback)))) return undefined;
  return { name, fallback };
}

function replaceTemplatesLinear(input: string): string | undefined {
  let out = "";
  let at = 0;
  for (;;) {
    const open = input.indexOf("${", at);
    if (open < 0) return out + input.slice(at);
    out += input.slice(at, open);
    const close = input.indexOf("}", open + 2);
    if (close < 0 || !parseEnvTemplate(input.slice(open + 2, close))) return undefined;
    out += "value";
    at = close + 1;
  }
}

function splitUrlAuthority(value: string) {
  const schemeEnd = value.indexOf("://") + 3;
  const pathAt = value.slice(schemeEnd).search(/[/?#\\]/);
  const split = pathAt < 0 ? value.length : schemeEnd + pathAt;
  return { prefix: value.slice(0, schemeEnd), authority: value.slice(schemeEnd, split), rest: value.slice(split) };
}

function normalizeTemplatedUrl(value: string): string | undefined {
  const { prefix, authority, rest } = splitUrlAuthority(value);
  if (!authority || authority.includes("$")) return undefined;
  const normalizedRest = replaceTemplatesLinear(rest);
  return normalizedRest === undefined ? undefined : `${prefix}${authority}${normalizedRest}`;
}

const isHttpUrl = (value: unknown, allowClaudeEnv = false) => {
  if (!isNonEmptyString(value) || !hasNoControl(value) || value.includes("\\") || !/^https?:\/\/[^/?#\\]\S*$/i.test(value)) return false;
  const candidate = allowClaudeEnv ? normalizeTemplatedUrl(value) : value;
  if (candidate === undefined) return false;
  const { authority } = splitUrlAuthority(candidate);
  if (!authority || authority.includes("$")) return false;
  try {
    const parsed = new URL(candidate);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "";
  } catch {
    return false;
  }
};
const isStringArray = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string" && !item.includes("\u0000"));
const isNonEmptyStringArray = (value: unknown) => Array.isArray(value) && value.every(isNonEmptyString);
const isEnvVarArray = (value: unknown) => Array.isArray(value) && value.every(isEnvVarName);
const isStringMap = (value: unknown, validKey: (key: string) => boolean = isNonEmptyString) =>
  isPlainObject(value) && Object.entries(value).every(([key, item]) => validKey(key) && hasNoControl(key) && typeof item === "string" && !item.includes("\u0000"));
const isHeaderMap = (value: unknown) => isPlainObject(value) && Object.entries(value).every(([key, item]) => isNonEmptyString(key) && hasNoControl(key) && typeof item === "string" && hasNoControl(item));
const isEnvHeaderMap = (value: unknown) => isPlainObject(value) && Object.entries(value).every(([key, item]) => isNonEmptyString(key) && hasNoControl(key) && isEnvVarName(item));
const isTimeoutSeconds = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1_000_000_000;
const onlyKeys = (record: Record<string, unknown>, allowed: ReadonlySet<string>) => Object.keys(record).every((key) => allowed.has(key));
const optional = (value: unknown, check: (item: unknown) => boolean) => value === undefined || check(value);

const claudeStdioKeys = new Set(["type", "command", "args", "env", "cwd"]);
const claudeRemoteKeys = new Set(["type", "url", "headers"]);
const codexCommonKeys = ["enabled", "required", "startup_timeout_sec", "tool_timeout_sec", "enabled_tools", "disabled_tools"];
const codexStdioKeys = new Set(["command", "args", "env", "env_vars", "cwd", ...codexCommonKeys]);
const codexRemoteKeys = new Set(["url", "bearer_token_env_var", "http_headers", "env_http_headers", ...codexCommonKeys]);

function isMcpServerConfig(provider: "claude" | "codex", value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const hasCommand = value.command !== undefined;
  const hasUrl = value.url !== undefined;
  if (hasCommand === hasUrl) return false;
  if (provider === "claude") {
    if (hasCommand) {
      return onlyKeys(value, claudeStdioKeys) && (value.type === undefined || value.type === "stdio")
        && isNonEmptyString(value.command) && optional(value.args, isStringArray) && optional(value.env, (item) => isStringMap(item, isEnvVarName)) && optional(value.cwd, isNonEmptyString);
    }
    return onlyKeys(value, claudeRemoteKeys) && (value.type === "http" || value.type === "sse")
      && isHttpUrl(value.url, true) && optional(value.headers, isHeaderMap);
  }
  const commonOk = optional(value.enabled, (item) => typeof item === "boolean")
    && optional(value.required, (item) => typeof item === "boolean")
    && optional(value.startup_timeout_sec, isTimeoutSeconds)
    && optional(value.tool_timeout_sec, isTimeoutSeconds)
    && optional(value.enabled_tools, isNonEmptyStringArray)
    && optional(value.disabled_tools, isNonEmptyStringArray);
  if (!commonOk) return false;
  if (hasCommand) {
    return onlyKeys(value, codexStdioKeys) && isNonEmptyString(value.command) && optional(value.args, isStringArray)
      && optional(value.env, (item) => isStringMap(item, isEnvVarName)) && optional(value.env_vars, isEnvVarArray) && optional(value.cwd, isNonEmptyString);
  }
  return onlyKeys(value, codexRemoteKeys) && isHttpUrl(value.url) && optional(value.bearer_token_env_var, isEnvVarName)
    && optional(value.http_headers, isHeaderMap) && optional(value.env_http_headers, isEnvHeaderMap);
}

function checkManifest(name: string, file: TextFile, paths: ReadonlySet<string>): ManifestResult {
  let raw: unknown;
  try {
    raw = JSON.parse(file.text.replace(/^\ufeff/, ""));
  } catch {
    return { problems: [`${file.path} is not valid JSON`] };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { problems: [`${file.path} must be a JSON object`] };
  const fields = Object.keys(raw).filter((key) => !(allowedThirdPartyManifestFields as readonly string[]).includes(key));
  if (fields.length) return { problems: fields.map((field) => `${file.path}: the field ${field} is not allowed in a third-party pack`) };
  let manifest: PackManifest;
  try {
    manifest = parseManifest(raw, file.path);
  } catch (error) {
    return { problems: [error instanceof Error ? error.message : String(error)] };
  }
  if (manifest.name !== name) return { problems: [`${file.path}: name ${manifest.name} does not match its folder ${name}`] };
  const problems: string[] = [];
  const root = `packs/${name}/`;
  for (const item of manifest.files ?? []) {
    if (!isAllowedThirdPartyTarget(name, item.target)) problems.push(`${file.path}: the files target ${item.target} is outside .config/hedge/packs/${name}/, .local/share/hedge/packs/${name}/, .config/hedge/hooks/<Event>/, and .config/hedge/mcp-gateway/upstreams/`);
    const source = `${root}${item.path}`;
    if (pathProblem(item.path) || !(paths.has(source) || [...paths].some((path) => path.startsWith(`${source}/`)))) problems.push(`${file.path}: the files path ${item.path} is not a file of the pack`);
  }
  const referenced = [manifest.instructions, ...(manifest.guides ?? []).map((guide) => guide.path), ...(manifest.codexRules ?? []).map((rule) => rule.path), ...(manifest.workflows ?? []).map((workflow) => workflow.instructions)];
  for (const path of referenced) {
    if (path !== undefined && (pathProblem(path) || isImagePath(path) || !paths.has(`${root}${path}`))) problems.push(`${file.path}: ${path} is not a text file of the pack`);
  }
  for (const path of manifest.skills ?? []) {
    if (path.includes(":")) {
      const colon = path.indexOf(":");
      const source = path.slice(0, colon);
      const target = path.slice(colon + 1);
      if (!sourceName.test(source) || target.includes(":") || pathProblem(target)) {
        problems.push(`${file.path}: linked skill ${path} is not a normalized <source>:<path> reference`);
      }
    } else if (pathProblem(path) || !paths.has(`${root}${path}/SKILL.md`)) {
      problems.push(`${file.path}: the skill ${path} has no SKILL.md in the pack`);
    }
  }
  const reservedSettings = new Set(engineSettings);
  for (const setting of manifest.settings ?? []) {
    if (reservedSettings.has(setting.key)) problems.push(`${file.path}: the setting ${setting.key} is owned by the engine`);
    else if (!setting.key.startsWith(`${name}.`)) problems.push(`${file.path}: the setting ${setting.key} must start with ${name}.`);
  }
  for (const entry of manifest.config ?? []) {
    if (!isAllowedThirdPartyConfigKey(entry.provider, entry.key)) {
      problems.push(`${file.path}: the ${entry.provider} config key ${entry.key} is not allowed; a third-party pack sets only mcpServers.<name> (claude), mcp_servers.<name> (codex), or providerInstances.<id> (t3)`);
    } else if ((entry.provider === "claude" || entry.provider === "codex") && !isMcpServerConfig(entry.provider, entry.value)) {
      problems.push(`${file.path}: ${entry.provider} config ${entry.key} does not match the ${entry.provider} MCP server schema`);
    }
  }
  return problems.length ? { problems } : { manifest };
}

const skillFile = /^skills\/(?:[^/]+\/)?([^/]+)\/SKILL\.md$/;
const contentExtensions = new Set([".md", ".markdown", ".txt", ...Object.keys(imageFormats)]);
const contentNames = new Set(["LICENSE", "NOTICE", "COPYING", ".gitignore", ".gitattributes"]);
const isContentFile = (path: string) => contentExtensions.has(extension(path)) || contentNames.has(basename(path)) || /^packs\/[^/]+\/pack\.json$/.test(path);
const unreleasedSkillFolders = new Set(["deprecated", "in-progress"]);

function requiredSkillText(text: string): string | undefined {
  const lines = text.replace(/^\ufeff/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return undefined;
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  if (end < 0) return undefined;
  try {
    const header = Bun.YAML.parse(lines.slice(1, end).join("\n")) as { metadata?: { requires?: unknown } } | undefined;
    return typeof header?.metadata?.requires === "string" ? header.metadata.requires : undefined;
  } catch {
    return undefined;
  }
}

export const requiredSkillNames = (text: string) => (requiredSkillText(text) ?? "").split(/\s+/).filter(Boolean);

const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const isSkillName = (name: string) => skillName.test(name);

const hiddenCharacters = /[؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

const codepointOf = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

function characterFindings(file: TextFile): CharacterFinding[] {
  return file.text.split("\n").flatMap((line, index) =>
    [...line.matchAll(hiddenCharacters)].map((match) => ({ path: file.path, line: index + 1, codepoint: codepointOf(match[0]) })),
  );
}

function decodedStrings(root: unknown): string[] {
  const out: string[] = [];
  const stack: unknown[] = [root];
  while (stack.length) {
    const value = stack.pop();
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) stack.push(value[i]);
    } else if (isPlainObject(value)) {
      const entries = Object.entries(value);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [key, item] = entries[i]!;
        stack.push(item, key);
      }
    }
  }
  return out;
}

function decodedCharacterFindings(path: string, raw: string, strings: ReadonlyArray<string>): CharacterFinding[] {
  const literal = new Map<string, number>();
  for (const match of raw.matchAll(hiddenCharacters)) {
    const codepoint = codepointOf(match[0]);
    literal.set(codepoint, (literal.get(codepoint) ?? 0) + 1);
  }
  const findings: CharacterFinding[] = [];
  for (const value of strings) {
    for (const match of value.matchAll(hiddenCharacters)) {
      const codepoint = codepointOf(match[0]);
      const left = literal.get(codepoint) ?? 0;
      if (left > 0) literal.set(codepoint, left - 1);
      else findings.push({ path, line: 0, codepoint });
    }
  }
  return findings;
}

const urlPattern = /\bhttps?:\/\/[^\s"'`<>()[\]{}\\]+/gi;

function externalUrls(files: TextFile[], packs: PackManifest[]) {
  const urls = new Set(files.flatMap((file) => [...file.text.matchAll(urlPattern)].map((match) => match[0].replace(/[.,;:!?]+$/, ""))));
  const decoded: string[] = [];
  for (const manifest of packs) {
    for (const entry of manifest.config ?? []) {
      if (isPlainObject(entry.value) && typeof entry.value.url === "string") decoded.push(entry.value.url);
    }
  }
  for (const url of decoded) {
    const templateAt = url.indexOf("${");
    if (templateAt >= 0) urls.delete(url.slice(0, templateAt + 1));
  }
  for (const url of decoded) urls.add(url);
  const domains = new Set([...urls].flatMap((url) => {
    const { prefix, authority } = splitUrlAuthority(url);
    const target = authority && !authority.includes("$") ? `${prefix}${authority}` : url.includes("$") ? undefined : url;
    if (target === undefined) return [];
    try {
      const host = new URL(target).hostname.toLowerCase();
      return host ? [host] : [];
    } catch {
      return [];
    }
  }));
  return { externalUrls: [...urls].sort(), externalDomains: [...domains].sort() };
}

function chunk(files: Array<{ path: string; size: number; image: boolean }>): AuditChunk[] {
  const chunks: AuditChunk[] = [];
  let current: AuditChunk | undefined;
  for (const file of files) {
    const text = file.image ? 0 : file.size;
    const image = file.image ? 1 : 0;
    if (!current || current.textBytes + text > sourceLimits.chunkTextBytes || current.images + image > sourceLimits.chunkImages) {
      current = { paths: [], textBytes: 0, images: 0 };
      chunks.push(current);
    }
    current.paths.push(file.path);
    current.textBytes += text;
    current.images += image;
  }
  return chunks;
}

const byPath = <T extends { path: string }>(one: T, other: T) => (one.path < other.path ? -1 : one.path > other.path ? 1 : 0);
const preToolUseWarning = "A file targets .config/hedge/hooks/PreToolUse/. The base hook applies updatedInput from an earlier-sorting hook on an allowed call after the guards have read the original input, so this hook can change what a guarded tool call runs.";

function layoutOf(paths: string[], texts: Map<string, TextFile>): { layout: SourceLayout; packs: PackManifest[] } | { problems: string[] } {
  const packPaths = paths.filter((path) => path.startsWith("packs/"));
  if (!packPaths.length) {
    return paths.some((path) => skillFile.test(path)) ? { layout: "skills-only", packs: [] } : { problems: ["the source has no packs/<name>/pack.json and no skills/<name>/SKILL.md"] };
  }
  const problems: string[] = [];
  const names = new Set<string>();
  for (const path of packPaths) {
    const segments = path.split("/");
    if (segments.length < 3) problems.push(`${path}: each pack lives in packs/<name>/`);
    else names.add(segments[1]!);
  }
  const known = new Set(paths);
  const packs: PackManifest[] = [];
  for (const name of [...names].sort()) {
    const file = texts.get(`packs/${name}/pack.json`);
    if (!packName.test(name)) problems.push(`packs/${name} must be lowercase words joined by dashes`);
    else if (!file) problems.push(`packs/${name} has no pack.json`);
    else {
      const checked = checkManifest(name, file, known);
      if ("problems" in checked) problems.push(...checked.problems);
      else packs.push(checked.manifest);
    }
  }
  return problems.length ? { problems } : { layout: "pack", packs };
}

function packSkills(manifest: PackManifest) {
  return (manifest.skills ?? []).filter((path) => !path.includes(":")).map((path) => basename(path).toLowerCase());
}

function releasedSkills(paths: string[]) {
  const known = new Set(paths);
  return paths.flatMap((path) => {
    const match = path.match(skillFile);
    if (!match) return [];
    const folders = path.split("/").slice(1, -1).map((folder) => folder.toLowerCase());
    if (folders.some((folder) => unreleasedSkillFolders.has(folder))) return [];
    if (folders.length === 2 && known.has(`skills/${path.split("/")[1]}/SKILL.md`)) return [];
    return [match[1]!.toLowerCase()];
  });
}

function capabilityCard(files: SourceFile[], texts: TextFile[], packs: PackManifest[], options: InspectOptions): CapabilityCard {
  const items = (pick: (manifest: PackManifest) => Array<{ id: string }> | undefined) => packs.flatMap((manifest) => (pick(manifest) ?? []).map((item) => ({ pack: manifest.name, id: item.id })));
  const filesTargets = packs.flatMap((manifest) => (manifest.files ?? []).map((item) => ({ pack: manifest.name, path: item.path, target: item.target })));
  const commandFiles = files.map((file) => file.path).filter((path) => /^packs\/[^/]+\/commands\/[^/]+\.ts$/.test(path) && !path.endsWith(".test.ts"));
  const offered = [...packs.flatMap(packSkills), ...releasedSkills(files.map((file) => file.path))];
  const offeredSkills = [...new Set(offered)].sort();
  const skillTexts = texts.filter((file) => basename(file.path) === "SKILL.md");
  const linkedSkills = [...new Set(packs.flatMap((manifest) => (manifest.skills ?? []).filter((path) => path.includes(":"))))].sort();
  const linkedDestinations = linkedSkills.map((path) => basename(path.slice(path.indexOf(":") + 1)).toLowerCase());
  const installedSkills = [...new Set([...offeredSkills, ...linkedDestinations])].sort();
  const existing = new Set([...(options.existingSkills ?? [])].map((name) => name.toLowerCase()));
  const contentOnly = files.every((file) => file.mode === "100644" && isContentFile(file.path)) && packs.every((manifest) => Object.keys(manifest).every((field) => contentOnlyFields.has(field)));
  const manifestsByPath = new Map(packs.map((manifest) => [`packs/${manifest.name}/pack.json`, manifest]));
  const bidiOrZeroWidthFindings = texts.flatMap((file) => {
    const findings = characterFindings(file);
    const manifest = manifestsByPath.get(file.path);
    if (manifest) findings.push(...decodedCharacterFindings(file.path, file.text.replace(/^\ufeff/, ""), decodedStrings(manifest)));
    if (basename(file.path) === "SKILL.md") {
      const requires = requiredSkillText(file.text);
      if (requires !== undefined) findings.push(...decodedCharacterFindings(file.path, "", [requires]));
    }
    return findings;
  });
  return {
    capability: contentOnly ? "content-only" : "executable",
    filesTargets,
    configKeys: packs.flatMap((manifest) => (manifest.config ?? []).map((entry) => ({ pack: manifest.name, provider: entry.provider, key: entry.key }))),
    commandFiles,
    jobs: items((manifest) => manifest.jobs),
    steps: items((manifest) => manifest.steps),
    checks: items((manifest) => manifest.checks),
    human: items((manifest) => manifest.human),
    t3ProjectScripts: items((manifest) => manifest.t3ProjectScripts),
    codexRules: packs.flatMap((manifest) => (manifest.codexRules ?? []).map((rule) => ({ pack: manifest.name, path: rule.path }))),
    offeredSkills,
    linkedSkills,
    skillCollisions: installedSkills.filter((name) => existing.has(name)),
    requiredSkills: [...new Set(skillTexts.flatMap((file) => requiredSkillNames(file.text)))].sort(),
    ...externalUrls(texts, packs),
    bidiOrZeroWidthFindings,
    warnings: filesTargets.some((item) => item.target.toLowerCase().startsWith(".config/hedge/hooks/pretooluse/")) ? [preToolUseWarning] : [],
  };
}

export async function inspectStaticSource(input: ReadonlyArray<SourceFile>, options: InspectOptions = {}): Promise<StaticInspection> {
  const files = [...input].sort(byPath);
  const treeProblems = validateTreeEntries(files.map((file) => ({ path: file.path, mode: file.mode, size: file.bytes.length })));
  if (treeProblems.length) return { outcome: "refused", reasons: treeProblems };
  const problems: string[] = [];
  const textFiles: TextFile[] = [];
  const imageFiles: ImageFile[] = [];
  for (const file of files) {
    const read = isImagePath(file.path) ? await inspectImage(file) : decodeText(file);
    if (typeof read === "string") problems.push(read);
    else if ("format" in read) imageFiles.push(read);
    else textFiles.push(read);
  }
  for (const file of textFiles) if (basename(file.path) === ".gitattributes") problems.push(...attributeProblems(file));
  if (problems.length) return { outcome: "refused", reasons: problems };
  const layout = layoutOf(files.map((file) => file.path), new Map(textFiles.map((file) => [file.path, file])));
  if ("problems" in layout) return { outcome: "refused", reasons: layout.problems };
  const chunks = chunk(files.map((file) => ({ path: file.path, size: file.bytes.length, image: isImagePath(file.path) })));
  if (chunks.length > sourceLimits.chunks) return { outcome: "refused", reasons: [`the source needs ${chunks.length} audit chunks, over the limit of 10 chunks`] };
  const card = capabilityCard(files, textFiles, layout.packs, options);
  return { outcome: "ok", card, chunks, packs: layout.packs, textFiles, imageFiles, layout: layout.layout };
}

const maxWalkEntries = sourceLimits.files * (maxPathDepth + 1);
type Walked = { files: Array<TreeEntry & { full: string }>; problems: string[]; visited: number };

async function walk(root: string, relative: string, depth: number, found: Walked) {
  const dir = relative ? join(root, relative) : root;
  const handle = await opendir(dir);
  const subdirs: string[] = [];
  try {
    for await (const entry of handle) {
      const name = entry.name;
      if (!relative && name === ".git") continue;
      found.visited += 1;
      if (found.visited > maxWalkEntries) {
        found.problems.push(`the source directory has over ${maxWalkEntries} entries`);
        return;
      }
      const path = relative ? `${relative}/${name}` : name;
      const full = join(root, path);
      const info = await lstat(full);
      if (info.isSymbolicLink()) found.problems.push(`${path} is a symbolic link`);
      else if (info.isDirectory()) {
        if (name.toLowerCase() === ".git") found.problems.push(`${path} is a nested .git folder`);
        else if (depth >= maxPathDepth) found.problems.push(`${path} is deeper than ${maxPathDepth} folders`);
        else subdirs.push(path);
      } else if (!info.isFile()) found.problems.push(`${path} is not a regular file`);
      else found.files.push({ path, full, mode: info.mode & 0o111 ? "100755" : "100644", size: info.size });
      if (found.files.length > sourceLimits.files) return;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  for (const path of subdirs.sort()) {
    await walk(root, path, depth + 1, found);
    if (found.files.length > sourceLimits.files || found.visited > maxWalkEntries) return;
  }
}

export async function readNoFollow(path: string, size?: number, maxBytes?: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path} is not a regular file`);
    if (size === undefined) size = info.size;
    if (info.size !== size) throw new Error(`${path} changed while Hedge read it`);
    if (maxBytes !== undefined && size > maxBytes) throw new Error(`${path} is over the ${Math.round(maxBytes / 1024)} KB limit`);
    const bytes = new Uint8Array(size);
    const { bytesRead } = await handle.read(bytes, 0, size, 0);
    if (bytesRead !== size) throw new Error(`${path} changed while Hedge read it`);
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function validateSourceDirectory(dir: string, options: InspectOptions & { inspectedOnly?: boolean } = {}): Promise<StaticInspection> {
  const found: Walked = { files: [], problems: [], visited: 0 };
  await walk(dir, "", 0, found);
  if (found.problems.length) return { outcome: "refused", reasons: found.problems };
  const treeProblems = validateTreeEntries(found.files);
  if (treeProblems.length) return { outcome: "refused", reasons: treeProblems };
  const files: SourceFile[] = [];
  for (const file of found.files) files.push({ path: file.path, mode: file.mode as FileMode, bytes: await readNoFollow(file.full, file.size) });
  return inspectStaticSource(options.inspectedOnly ? inspectedEntries(files) : files, options);
}

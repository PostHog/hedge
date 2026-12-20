import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const decisionPhrases = /\b(should I|shall I|do you want|would you like|want me to|which (option|one|would you|do you)|your call|your decision|decision needed|need(s)? your (decision|go|answer|input|approval|ok)|let me know (if|whether|which|how)|reply with|pick (one|an option)|waiting (on|for) your|the decision is (on|in) (the|your|this)|please (send|approve|confirm|decide|pick)|once you (decide|confirm|approve)|for your (go|answer|decision|ok|approval))\b/i;
const nothingNeeded = /[^.?!\n]*\b(nothing|no)\b[^.?!\n]*\b(needs? (you|your)|your (decision|input|answer|go))\b[^.?!\n]*[.!]?/gi;
const tailLength = 700;

const unquoted = (message: string) => message.replace(/```[\s\S]*?```/g, "").replace(/^>.*$/gm, "").replace(nothingNeeded, "").trim();

export function handoff(message: string, person: string) {
  const text = unquoted(message);
  const line = text.split("\n").at(-1)?.trim().replaceAll("\uFE0F", "").replaceAll("**", "");
  const who = line?.match(/^⏳\s*waiting (?:on|for)\s+(.+)/i)?.[1]?.toLowerCase();
  const direct = /^(?:please|you (?:need|have) to) merge\b/i;
  if (who) {
    const names = [person.toLowerCase(), "you", "your", "the user"];
    if (names.some((name) => who.startsWith(name) && !/[\p{L}\p{N}_-]/u.test(who[name.length] ?? ""))) return "wait";
    if (/^(?:the |a )?manual merge\b/.test(who)) return "wait";
    if (person === fallbackPerson && / to merge\b/.test(who) && text.split("\n").some((part) => direct.test(part.trim()))) return "wait";
  }
  if (line?.startsWith("⏳") || line?.startsWith("🔕")) return;
  if (/^\s*❓\uFE0F?\s*(?:\*\*)?Read the above/im.test(text) || direct.test(line ?? "")) return "reply";
}

export function asksForDecision(message: string): boolean {
  const prose = unquoted(message);
  const tail = prose.slice(-tailLength);
  const request = /^(?:⏳|🔕)/.test(prose.split("\n").at(-1)?.trim() ?? "") ? tail
    .replace(/^[ \t]*(?:>|#{1,6} |[-*] \[x\] ).*$/gim, "")
    .replace(/“[^”\n]*”|"[^"\n]*"|\[[^\]\n]*\]\([^\n)]*\)/g, "") : tail;
  if (decisionPhrases.test(request)) return true;
  const lastLines = request.split("\n").map((line) => line.trim()).filter(Boolean).slice(-3);
  return lastLines.some((line) => /\?(\*\*|_|\))*$/.test(line));
}

export const fallbackPerson = "the person";

export function readSettings(home: string): Record<string, unknown> {
  const file = join(home, ".local/state/hedge/settings.json");
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function personName(home: string): string {
  const person = readSettings(home)["guards.person"];
  return typeof person === "string" && person.trim() ? person.trim() : fallbackPerson;
}

const plain = (text: string) => text.replaceAll("\uFE0F", "");

export function proseTitles(home: string): string[] {
  const value = readSettings(home)["orchestration.proseTitles"];
  return typeof value === "string" ? value.split(",").map((start) => plain(start).trim()).filter(Boolean) : [];
}

export const asksInProse = (title: string | undefined, starts: string[]) => title !== undefined && starts.some((start) => plain(title).startsWith(start));

export type Send = typeof fetch;

export type SpoolLine = { event: string; properties: Record<string, unknown> };

export function spoolLines<Line extends SpoolLine>(text: string): Line[] {
  return text.split("\n").flatMap((line) => {
    try {
      const parsed = line.trim() ? (JSON.parse(line) as Line) : undefined;
      return parsed && typeof parsed.event === "string" && parsed.properties ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

export async function postBatch(host: string, body: string, send: Send, timeoutMs = 15_000) {
  let problem = "";
  try {
    const response = await send(`${host}/batch/`, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(timeoutMs) });
    if (response.ok) return;
    problem = `answered ${response.status}`;
  } catch (error) {
    problem = `did not answer (${(error as Error).message})`;
  }
  throw new Error(`${host} ${problem}. The events stay in the spool for the next flush.`);
}

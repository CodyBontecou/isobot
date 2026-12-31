/**
 * Where a builder session's time went, from its Claude Code transcript (the session's JSONL file).
 *
 * A builder that times out returns nothing: no result, no summary. Its transcript is still on disk (or in the
 * Container), with a timestamp on every model message and tool result. This turns it into a short breakdown for
 * the failure message, so a timeout says which steps ate the hour instead of only that it ran out.
 */

/** Claude Code's project folder name for a working directory: every character but letters and digits becomes `-`. */
export function transcriptPath(home: string, cwd: string, sessionId: string): string {
  return `${home.replace(/\/$/, "")}/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`;
}

/** The session a builder call runs: its `--session-id` or `--resume` value. */
export function sessionOfArgs(args: string[]): string | null {
  for (const flag of ["--session-id", "--resume"]) {
    const at = args.indexOf(flag);
    if (at >= 0 && args[at + 1]) return args[at + 1];
  }
  return null;
}

interface Step { label: string; start: number; end: number | null }

const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;

/** A step's label: the tool, and for shell tools the command's start. */
function label(name: string, input: unknown): string {
  const tool = name.replace(/^mcp__isobot__/, "isobot ");
  const i = (input ?? {}) as Record<string, unknown>;
  const command = typeof i.command === "string" ? i.command : typeof i.cmd === "string" ? i.cmd : null;
  if (command) return `${tool}: ${command.replace(/\s+/g, " ").trim().slice(0, 90)}`;
  const target = [i.file_path, i.path, i.pattern, i.action, i.platform].find(v => typeof v === "string") as string | undefined;
  return target ? `${tool} ${target.slice(0, 60)}` : tool;
}

/**
 * A few lines: the session's span, time in tools against time in the model, the longest steps, and a step still
 * running when it stopped. Null when the transcript has no timed steps. `stoppedAt` closes an unfinished step.
 */
export function summarizeTranscript(jsonl: string, stoppedAt: number = Date.now()): string | null {
  const steps = new Map<string, Step>();
  let first = Infinity;
  let last = -Infinity;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let entry: { type?: string; timestamp?: string; message?: { content?: unknown } };
    try { entry = JSON.parse(line); } catch { continue; }
    const at = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
    if (Number.isNaN(at)) continue;
    first = Math.min(first, at);
    last = Math.max(last, at);
    const content = Array.isArray(entry.message?.content) ? entry.message!.content as Record<string, unknown>[] : [];
    for (const part of content) {
      if (entry.type === "assistant" && part.type === "tool_use" && typeof part.id === "string") {
        steps.set(part.id, { label: label(String(part.name ?? "tool"), part.input), start: at, end: null });
      } else if (entry.type === "user" && part.type === "tool_result" && typeof part.tool_use_id === "string") {
        const step = steps.get(part.tool_use_id);
        if (step && step.end === null) step.end = at;
      }
    }
  }
  if (!steps.size || !Number.isFinite(first)) return null;
  const end = Math.max(last, stoppedAt);
  const open = [...steps.values()].filter(s => s.end === null);
  const timed = [...steps.values()].map(s => ({ ...s, ms: (s.end ?? end) - s.start }));
  const inTools = timed.reduce((sum, s) => sum + s.ms, 0);
  const span = end - first;
  // Per tool (shell commands by their first word), most time first.
  const byTool = new Map<string, { ms: number; n: number }>();
  for (const s of timed) {
    const key = s.label.replace(/: (\S+).*/, ": $1");
    const t = byTool.get(key) ?? { ms: 0, n: 0 };
    t.ms += s.ms; t.n += 1;
    byTool.set(key, t);
  }
  const tools = [...byTool].sort((a, b) => b[1].ms - a[1].ms).slice(0, 6)
    .map(([key, t]) => `${key} ×${t.n} ${minutes(t.ms)}`).join("; ");
  const longest = timed.sort((a, b) => b.ms - a.ms).slice(0, 5)
    .map(s => `- ${minutes(s.ms)}${s.end === null ? " (still running)" : ""}: ${s.label}`);
  return [
    `Where the time went (${minutes(span)} over ${steps.size} tool calls): tools ${minutes(inTools)}, model ${minutes(Math.max(0, span - inTools))}.`,
    `By tool: ${tools}.`,
    "Longest steps:",
    ...longest,
    ...(open.length ? [`Running when it stopped: ${open.map(s => s.label).join("; ").slice(0, 200)}`] : []),
  ].join("\n");
}

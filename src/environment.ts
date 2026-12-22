import type { Context } from "./pipeline.js";
import { readEnv } from "./secrets/refs.js";
import type { AppSpec } from "./types.js";

// Vault values reach the app as a file, never baked into an image layer

// Written to the host, so no value appears in an argument list
export async function envFileFor(app: AppSpec, context: Context) {
  if (!app.secrets) return undefined;

  const contents = await readEnv(app.secrets, context.secrets);
  return await context.host.write(`apps/${app.name}/env`, dockerEnv(contents));
}

// The flag, or nothing at all for an app that names no secrets
export async function envFlags(app: AppSpec, context: Context) {
  const path = await envFileFor(app, context);
  return path ? [`--env-file ${path}`] : [];
}

// Docker's env file is not dotenv: a quote there stays part of the value
export function dockerEnv(contents: string) {
  const lines = Object.entries(parseEnv(contents)).map(([key, value]) => {
    // One variable per line, so there is no spelling of this docker reads back
    if (value.includes("\n")) {
      throw new Error(
        `${key} spans more than one line, which a docker env file cannot carry. ` +
          "Pass it as a file secret instead",
      );
    }

    return `${key}=${value}`;
  });

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

type EnvEntry = { key: string; value: string; lines: string[] };

// KEY=value, quotes stripped, blank lines and comments skipped
export function parseEnv(contents: string) {
  return Object.fromEntries(readEntries(contents).map((entry) => [entry.key, entry.value]));
}

// Only these variables, each written as the file wrote it, so quoting means what it
// meant there. Every one when absent. A name the file lacks fails the build plainly
export function pickEnv(contents: string, names: string[] | undefined, app: string) {
  if (!names) return contents;

  const entries = new Map(readEntries(contents).map((entry) => [entry.key, entry]));
  const missing = names.filter((name) => !entries.has(name));

  if (missing.length > 0) {
    throw new Error(
      `${app} builds with ${missing.join(", ")}, which its secrets do not hold`,
    );
  }

  const kept = names.flatMap((name) => entries.get(name)?.lines ?? []);
  return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

function readEntries(contents: string) {
  const entries: EnvEntry[] = [];
  const lines = contents.split("\n");

  for (let at = 0; at < lines.length; at += 1) {
    const first = at;
    const text = (lines[at] ?? "").trim();
    if (!text || text.startsWith("#")) continue;

    const split = text.indexOf("=");
    if (split < 1) continue;

    const key = text.slice(0, split).replace(/^export\s+/, "").trim();
    const start = text.slice(split + 1).trim();
    const edge = start[0];
    const add = (value: string) => entries.push({ key, value, lines: lines.slice(first, at + 1) });

    if (edge !== '"' && edge !== "'") {
      add(start);
      continue;
    }

    if (start.length > 1 && start.endsWith(edge)) {
      add(start.slice(1, -1));
      continue;
    }

    // Take whole lines until the quote closes, so a pem arrives whole
    const held = [start.slice(1)];

    while (at + 1 < lines.length) {
      at += 1;
      const next = (lines[at] ?? "").trimEnd();

      if (next.endsWith(edge)) {
        held.push(next.slice(0, -1));
        break;
      }

      held.push(next);
    }

    add(held.join("\n"));
  }

  // A key written twice keeps its last value, as it did before
  return [...new Map(entries.map((entry) => [entry.key, entry])).values()];
}

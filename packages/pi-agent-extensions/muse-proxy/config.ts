import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_RECOVERIES, MAX_RECOVERIES_LIMIT } from "./recovery.ts";
import { DEFAULT_LIMITS } from "./session.ts";

export const DEFAULT_BASE_URL = "http://pi4:8766/v1";
export const CONFIG_FILE = join(homedir(), ".pi", "agent", "muse-proxy.json");

export interface MuseProxyEndpoint {
  name: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface MuseConfig {
  baseUrl: string;
  apiKey: string;
  /** Name of the chosen pool entry, or "default" when no entry was chosen. */
  endpoint: string;
  maxChars: number;
  rotateTurns: number;
  minGapMs: number;
  /** Nudges and re-armed chats one turn may spend on a Muse that stopped following the work. */
  maxRecoveries: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, file = CONFIG_FILE): MuseConfig {
  let fromFile: { baseUrl?: string; apiKey?: string; endpoints?: MuseProxyEndpoint[] } = {};
  try {
    if (existsSync(file)) fromFile = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`muse-proxy: cannot parse ${file}`);
  }
  const endpointName = env.PI_MUSE_PROXY_ENDPOINT;
  let chosen: MuseProxyEndpoint | undefined;
  let endpoint = "default";
  if (endpointName) {
    const endpoints = Array.isArray(fromFile.endpoints) ? fromFile.endpoints : [];
    chosen = endpoints.find((e) => e?.name === endpointName);
    if (!chosen) {
      const known = endpoints
        .map((e) => e?.name)
        .filter((n): n is string => typeof n === "string" && n.length > 0);
      throw new Error(
        `muse-proxy: unknown endpoint "${endpointName}". Known endpoints: ${known.length ? known.join(", ") : "(none)"}`,
      );
    }
    endpoint = chosen.name;
  }
  const apiKey = env.PI_MUSE_PROXY_KEY ?? chosen?.apiKey ?? fromFile.apiKey ?? "";
  if (!apiKey) {
    throw new Error(
      `muse-proxy: no API key. Set PI_MUSE_PROXY_KEY or put {"baseUrl","apiKey"} in ${file}.`,
    );
  }
  const baseUrl = (env.PI_MUSE_PROXY_URL ?? chosen?.baseUrl ?? fromFile.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const maxChars = Number.parseInt(env.PI_MUSE_PROXY_MAX_CHARS ?? "", 10);
  const rotate = Number.parseInt(env.PI_MUSE_PROXY_ROTATE_TURNS ?? "", 10);
  const gap = Number.parseInt(env.PI_MUSE_PROXY_MIN_GAP_MS ?? "", 10);
  const recoveries = Number.parseInt(env.PI_MUSE_PROXY_MAX_RECOVERIES ?? "", 10);
  return {
    baseUrl,
    apiKey,
    endpoint,
    maxChars: Number.isFinite(maxChars) && maxChars > 1000 ? maxChars : DEFAULT_LIMITS.maxChars,
    rotateTurns: Number.isFinite(rotate) && rotate >= 2 ? rotate : DEFAULT_LIMITS.rotateTurns ?? 14,
    minGapMs: Number.isFinite(gap) && gap >= 0 ? gap : 1500,
    // 0 turns recovery off; anything above the hard ceiling is clamped so a turn always ends.
    maxRecoveries: Number.isFinite(recoveries) && recoveries >= 0
      ? Math.min(recoveries, MAX_RECOVERIES_LIMIT)
      : DEFAULT_MAX_RECOVERIES,
  };
}

export function errorMessageFromBody(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body);
    const detail = parsed?.error?.message ?? parsed?.message ?? parsed?.detail;
    if (typeof detail === "string" && detail) return `muse-proxy ${status}: ${detail}`;
  } catch { /* not JSON */ }
  return `muse-proxy ${status}: ${body.slice(0, 300) || "empty response"}`;
}

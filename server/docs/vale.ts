import { execFile } from "node:child_process";
import { EXEC_ENV } from "../config";
import { valeConfig } from "./files";

export interface ValeAlert {
  line: number;
  check: string;
  severity: "suggestion" | "warning" | "error";
  message: string;
  match: string;
}

/** Runs Vale with the plugin's config. Vale exits 1 when it finds errors, so read stdout regardless. */
export async function runVale(file: string): Promise<ValeAlert[]> {
  const config = await valeConfig();
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile("vale", ["--config", config, "--output=JSON", "--no-exit", file], { env: EXEC_ENV, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (error, out, stderr) => {
      if (error && !out) {
        reject(new Error(/ENOENT/.test(error.message) ? "Vale is not installed (brew install vale)." : `Vale failed: ${stderr || error.message}`));
        return;
      }
      resolve(out);
    });
  });
  const parsed = JSON.parse(stdout || "{}") as Record<string, Array<{ Line: number; Check: string; Severity: ValeAlert["severity"]; Message: string; Match: string }>>;
  return Object.values(parsed)
    .flat()
    .map((a) => ({ line: a.Line, check: a.Check, severity: a.Severity, message: a.Message, match: a.Match }));
}

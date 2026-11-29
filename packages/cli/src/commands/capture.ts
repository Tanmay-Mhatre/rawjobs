import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { captureJob, defaultDataDir, loadConfig, readJobs } from "@rawjobs/core";
import { readStdin } from "../util";

/** Read a job link ({ "url": … } on stdin): from your jobs, else its board once; prints a CaptureResult as JSON. Saves nothing. */
export async function cmdCapture(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { data: { type: "string", default: defaultDataDir() } }, allowPositionals: false });
  const out = (o: unknown) => console.log(JSON.stringify(o));
  let url = "";
  try {
    url = String((JSON.parse((await readStdin()) || "{}") as { url?: unknown }).url ?? "").slice(0, 2000);
  } catch {
    // Not JSON: nothing to read.
  }
  let config: ReturnType<typeof loadConfig>["config"];
  try {
    config = loadConfig().config;
  } catch {
    out({ kind: "error", message: "Finish setup first." });
    return 0;
  }
  out(await captureJob(url, { config, jobs: readJobs(resolve(values.data)) }));
  return 0;
}

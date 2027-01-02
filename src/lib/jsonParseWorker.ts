import { parentPort } from "node:worker_threads";

parentPort?.on("message", (text: string) => {
  try {
    parentPort?.postMessage({ ok: true, value: JSON.parse(text) });
  } catch (error) {
    parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : "parse_failed" });
  }
});

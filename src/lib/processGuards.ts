/**
 * Keep the single API process alive when a background promise rejects.
 * The error is logged without request bodies, tokens, or secrets.
 */

let installed = false;

function messageOf(error: unknown) {
  if (error instanceof Error) return error.message.slice(0, 300);
  return String(error ?? "unknown").slice(0, 300);
}

export function installProcessGuards() {
  if (installed || process.env.NODE_ENV === "test") return false;
  installed = true;
  process.on("unhandledRejection", (reason) => {
    console.error("[process] unhandled rejection:", messageOf(reason));
  });
  process.on("uncaughtException", (error) => {
    console.error("[process] uncaught exception:", messageOf(error));
  });
  return true;
}

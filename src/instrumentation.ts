// Runs once when the server process starts: provision the engine in the background
// and settle any transfers a previous process left half-done.

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  const [{ warmEngine }, { jobManager }] = await Promise.all([import("./lib/engine"), import("./lib/queue")]);
  warmEngine();
  jobManager()
    .boot()
    .catch((err: unknown) => console.error("[sluice] startup recovery failed", err));
}

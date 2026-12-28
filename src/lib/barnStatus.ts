/**
 * Barn inventory, tracker, and workspace all read one training status.
 * Trainer details win when they are set; otherwise the tracker row is used.
 */

const TRACKING = ["Race ready", "In training", "Recovering", "Entered", "Resting"] as const;
export type TrackingStatus = (typeof TRACKING)[number];

const TRAINER_TO_TRACKING: Record<string, TrackingStatus> = {
  "In training": "In training",
  Racing: "Race ready",
  Layup: "Recovering",
  "Turned out": "Resting",
  Shipped: "Resting",
  Resting: "Resting",
};

export function trackingStatusOf(value: unknown): TrackingStatus | "" {
  return typeof value === "string" && (TRACKING as readonly string[]).includes(value) ? (value as TrackingStatus) : "";
}

export function barnTrainingStatus(inventory: unknown, tracking: unknown): TrackingStatus {
  const trainer = inventory && typeof inventory === "object" ? (inventory as { trainer?: { status?: unknown } }).trainer : undefined;
  const trainerStatus = typeof trainer?.status === "string" ? TRAINER_TO_TRACKING[trainer.status] : "";
  if (trainerStatus) return trainerStatus;
  const inventoryStatus = inventory && typeof inventory === "object" ? (inventory as { status?: unknown }).status : "";
  if (inventoryStatus === "In training" || inventoryStatus === "IN TRAINING") return "In training";
  if (inventoryStatus === "Race ready" || inventoryStatus === "Racing") return "Race ready";
  const tracked = tracking && typeof tracking === "object" ? trackingStatusOf((tracking as { status?: unknown }).status) : "";
  return tracked || "Resting";
}

export function barnStatusCounts(rows: Array<{ inventory?: unknown; tracking?: unknown }>) {
  const counts = { horses: rows.length, inTraining: 0, raceReady: 0, recovering: 0, resting: 0 };
  for (const row of rows) {
    const status = barnTrainingStatus(row.inventory, row.tracking);
    if (status === "In training") counts.inTraining += 1;
    else if (status === "Race ready" || status === "Entered") counts.raceReady += 1;
    else if (status === "Recovering") counts.recovering += 1;
    else counts.resting += 1;
  }
  return counts;
}

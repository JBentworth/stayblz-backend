/** Barn View stays hidden unless ENABLE_BARN_VIEW is exactly "on". */

export function barnViewOn() {
  return process.env.ENABLE_BARN_VIEW === "on";
}

export const BARN_VIEW_DISCLAIMER =
  "AI Watch assists and does not replace physical checks or a foaling attendant.";

export function barnViewDisabled(res: { status: (code: number) => { json: (body: unknown) => unknown } }) {
  res.status(404).json({
    error: "Barn View is not available.",
    code: "feature_disabled",
  });
}

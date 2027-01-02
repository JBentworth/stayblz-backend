/**
 * Past-performance files are not sold or stored as downloadable PP PDFs.
 * Race-entry cards can still be listed. Callers use this flag for the empty state.
 */
export const PP_FILES_EMPTY = {
  connected: false,
  available: false,
  empty: true,
  message: "Past performance files are not available. Race entries can still be opened.",
} as const;

export function ppFilesState(runners?: Array<{ form?: unknown; last20Starts?: unknown } | null> | null) {
  const rows = Array.isArray(runners) ? runners : [];
  const hasForm = rows.some((row) => {
    const form = typeof row?.form === "string" ? row.form.trim() : "";
    const last20 = typeof row?.last20Starts === "string" ? row.last20Starts.trim() : "";
    return !!(form || last20);
  });
  if (hasForm) {
    return {
      connected: false,
      available: true,
      empty: false,
      message: "Stored race form is on this card. Downloadable PP files are not available.",
    };
  }
  return { ...PP_FILES_EMPTY };
}

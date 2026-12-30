export type EquibaseResult = {
  equibaseHorseId: string | null;
  horseName: string;
  sireId: string | null;
  foalYear: number | null;
  trackCode: string;
  trackName: string;
  raceDate: string;
  raceNumber: number;
  raceClass: string;
  finishPosition: number;
  fieldSize: number;
  officialEarnings: number;
  speedIndex: number | null;
  chartPdfUrl: string | null;
  isDisqualified: boolean;
};

export interface EquibaseClient {
  fetchResults(raceDate: string): Promise<EquibaseResult[]>;
}

export function foldHorseName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Fixture-backed client used until Equibase credentials exist. */
export class FixtureEquibaseClient implements EquibaseClient {
  constructor(private readonly rows: EquibaseResult[] = []) {}
  async fetchResults(raceDate: string): Promise<EquibaseResult[]> {
    return this.rows.filter((row) => row.raceDate === raceDate);
  }
}

function asResult(row: Record<string, unknown>, raceDate: string): EquibaseResult | null {
  const horseName = String(row.horseName ?? row.horse_name ?? row.horse ?? "").trim();
  const finishPosition = Number(row.finishPosition ?? row.finish_position ?? row.finish ?? 0);
  if (!horseName || !Number.isFinite(finishPosition) || finishPosition < 1) return null;
  return {
    equibaseHorseId: String(row.equibaseHorseId ?? row.equibase_horse_id ?? row.horseId ?? "").trim() || null,
    horseName,
    sireId: String(row.sireId ?? row.sire_id ?? "").trim() || null,
    foalYear: Number(row.foalYear ?? row.foal_year ?? 0) || null,
    trackCode: String(row.trackCode ?? row.track_code ?? "").trim() || "UNK",
    trackName: String(row.trackName ?? row.track_name ?? row.track ?? "").trim() || "Unknown",
    raceDate: String(row.raceDate ?? row.race_date ?? raceDate).slice(0, 10),
    raceNumber: Math.min(20, Math.max(1, Number(row.raceNumber ?? row.race_number ?? 1) || 1)),
    raceClass: String(row.raceClass ?? row.race_class ?? "Claiming"),
    finishPosition: Math.trunc(finishPosition),
    fieldSize: Math.max(Math.trunc(finishPosition), Number(row.fieldSize ?? row.field_size ?? finishPosition) || Math.trunc(finishPosition)),
    officialEarnings: Math.max(0, Number(row.officialEarnings ?? row.official_earnings ?? row.earnings ?? 0) || 0),
    speedIndex: Number(row.speedIndex ?? row.speed_index ?? NaN) || null,
    chartPdfUrl: String(row.chartPdfUrl ?? row.chart_pdf_url ?? "").trim() || null,
    isDisqualified: row.isDisqualified === true || row.is_disqualified === true || /\bdq\b|disqualif/i.test(String(row.comment ?? "")),
  };
}

/**
 * Live Equibase client. It never scrapes equibase.com. A contracted feed URL
 * (`EQUIBASE_API_URL`) is required; without it the Challenge sync skips Equibase.
 */
export class LiveEquibaseClient implements EquibaseClient {
  async fetchResults(raceDate: string): Promise<EquibaseResult[]> {
    const key = (process.env.EQUIBASE_API_KEY ?? "").trim();
    if (!key) throw new Error("Equibase credentials are not configured.");
    const base = (process.env.EQUIBASE_API_URL ?? "").trim();
    if (!base) throw new Error("Equibase feed URL is not configured.");
    const url = new URL(base);
    url.searchParams.set("date", raceDate);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Equibase feed answered HTTP ${res.status}.`);
    const body = await res.json();
    const rows = Array.isArray(body) ? body : Array.isArray(body?.results) ? body.results : [];
    return rows.flatMap((item: unknown) => {
      if (!item || typeof item !== "object") return [];
      const parsed = asResult(item as Record<string, unknown>, raceDate);
      return parsed ? [parsed] : [];
    });
  }
}

let client: EquibaseClient | null = null;

export function setEquibaseClient(next: EquibaseClient | null) {
  client = next;
}

export function equibaseClientInjected(): boolean {
  return client !== null;
}

export function equibaseClient(): EquibaseClient {
  if (client) return client;
  if ((process.env.EQUIBASE_API_KEY ?? "").trim() && (process.env.EQUIBASE_API_URL ?? "").trim()) return new LiveEquibaseClient();
  return new FixtureEquibaseClient(defaultFixtures());
}

export function defaultFixtures(): EquibaseResult[] {
  return [
    {
      equibaseHorseId: "QH-HORSE-001",
      horseName: "Corona Cartel 1",
      sireId: "QH-SIRE-001",
      foalYear: 2025,
      trackCode: "LA",
      trackName: "Los Alamitos",
      raceDate: "2027-03-27",
      raceNumber: 4,
      raceClass: "Allowance",
      finishPosition: 1,
      fieldSize: 9,
      officialEarnings: 18000,
      speedIndex: 92,
      chartPdfUrl: "https://www.equibase.com/static/chart/pdf/LA032727USA4.pdf",
      isDisqualified: false,
    },
    {
      equibaseHorseId: null,
      horseName: "First Zoomer 2",
      sireId: "QH-SIRE-002",
      foalYear: 2025,
      trackCode: "RP",
      trackName: "Remington Park",
      raceDate: "2027-03-27",
      raceNumber: 6,
      raceClass: "Stakes",
      finishPosition: 2,
      fieldSize: 10,
      officialEarnings: 7000,
      speedIndex: 88,
      chartPdfUrl: "https://www.equibase.com/static/chart/pdf/RP032727USA6.pdf",
      isDisqualified: false,
    },
  ];
}

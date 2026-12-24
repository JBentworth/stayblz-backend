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

/** Real Equibase client skeleton. It refuses to call the network until credentials are configured. */
export class LiveEquibaseClient implements EquibaseClient {
  async fetchResults(_raceDate: string): Promise<EquibaseResult[]> {
    const key = (process.env.EQUIBASE_API_KEY ?? "").trim();
    if (!key) throw new Error("Equibase credentials are not configured.");
    throw new Error("The live Equibase client is a skeleton until credentials and the feed contract are approved.");
  }
}

let client: EquibaseClient | null = null;

export function setEquibaseClient(next: EquibaseClient | null) {
  client = next;
}

export function equibaseClient(): EquibaseClient {
  if (client) return client;
  if ((process.env.EQUIBASE_API_KEY ?? "").trim()) return new LiveEquibaseClient();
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

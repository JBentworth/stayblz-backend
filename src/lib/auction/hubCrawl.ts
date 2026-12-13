import { AUCTION_USER_AGENT, catalogFetch, CatalogFetchError } from "./http";
import { crawlBlocked, robotsAllows } from "./robots";
import {
  parseFasig,
  parseHeritage,
  parseKeeneland,
  parseLosAlamitos,
  parseObs,
  parseRuidoso,
  type HubSaleDraft,
} from "./hubParse";

export type HubSource = {
  company: string;
  label: string;
  breed: "TB" | "QH";
  page: string;
  parse: (html: string, today: string) => HubSaleDraft[];
};

/** Public sales pages only. ruidoso.com itself serves a captcha and is not in this list. */
export const HUB_SOURCES: HubSource[] = [
  { company: "fasig-tipton", label: "Fasig-Tipton", breed: "TB", page: "https://www.fasigtipton.com/calendar/2027", parse: parseFasig },
  { company: "keeneland", label: "Keeneland", breed: "TB", page: "https://www.keeneland.com/sales/", parse: parseKeeneland },
  { company: "obs", label: "Ocala Breeders' Sales", breed: "TB", page: "https://obssales.com/sales-calendar/", parse: parseObs },
  { company: "heritage-place", label: "Heritage Place", breed: "QH", page: "https://heritageplace.com/", parse: parseHeritage },
  { company: "ruidoso", label: "Ruidoso", breed: "QH", page: "https://www.raceruidoso.com/horse-sales", parse: parseRuidoso },
  { company: "los-alamitos", label: "Los Alamitos Equine Sale", breed: "QH", page: "https://www.losalamitosequinesale.com/", parse: parseLosAlamitos },
];

export type CrawlCompanyResult = {
  company: string;
  label: string;
  page: string;
  blocked: boolean;
  reason: string;
  sales: HubSaleDraft[];
};

export async function crawlHub(today: string): Promise<CrawlCompanyResult[]> {
  const out: CrawlCompanyResult[] = [];
  for (const source of HUB_SOURCES) {
    out.push(await crawlOne(source, today));
  }
  return out;
}

async function crawlOne(source: HubSource, today: string): Promise<CrawlCompanyResult> {
  const root = new URL(source.page);
  const robotsUrl = `${root.origin}/robots.txt`;
  try {
    const robots = await catalogFetch(robotsUrl);
    if (crawlBlocked(robots.status, robots.body.toString("utf8"))) {
      return { company: source.company, label: source.label, page: source.page, blocked: true, reason: `robots.txt returned HTTP ${robots.status}`, sales: [] };
    }
    if (robots.status === 200 && !robotsAllows(robots.body.toString("utf8"), AUCTION_USER_AGENT, root.pathname)) {
      return { company: source.company, label: source.label, page: source.page, blocked: true, reason: "robots.txt disallows this page", sales: [] };
    }
  } catch (error) {
    return { company: source.company, label: source.label, page: source.page, blocked: true, reason: error instanceof CatalogFetchError ? error.message : "robots.txt could not be read", sales: [] };
  }
  try {
    const page = await catalogFetch(source.page);
    const body = page.body.toString("utf8");
    if (crawlBlocked(page.status, body)) {
      return { company: source.company, label: source.label, page: source.page, blocked: true, reason: `the sales page returned HTTP ${page.status}`, sales: [] };
    }
    if (page.status !== 200) {
      return { company: source.company, label: source.label, page: source.page, blocked: false, reason: `HTTP ${page.status}`, sales: [] };
    }
    return { company: source.company, label: source.label, page: source.page, blocked: false, reason: "", sales: source.parse(body, today) };
  } catch (error) {
    return { company: source.company, label: source.label, page: source.page, blocked: true, reason: error instanceof CatalogFetchError ? error.message : "the sales page could not be read", sales: [] };
  }
}

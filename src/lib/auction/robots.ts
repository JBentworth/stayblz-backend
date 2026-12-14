/**
 * A small robots.txt check. The first matching group for our user agent wins; otherwise the * group.
 * The longest rule for the path decides Allow vs Disallow.
 */

type Rule = { allow: boolean; path: string };

export function robotsAllows(body: string, userAgent: string, path: string): boolean {
  const groups = parseGroups(body);
  const agent = userAgent.toLowerCase();
  const specific = groups.find((group) => group.agents.some((name) => name !== "*" && agent.includes(name)));
  const star = groups.find((group) => group.agents.includes("*"));
  const rules = specific?.rules.length ? specific.rules : (star?.rules ?? []);
  let winner: Rule | null = null;
  for (const rule of rules) {
    if (!pathMatches(path, rule.path)) continue;
    if (!winner || rule.path.length > winner.path.length) winner = rule;
  }
  return winner ? winner.allow : true;
}

function parseGroups(body: string): { agents: string[]; rules: Rule[] }[] {
  const groups: { agents: string[]; rules: Rule[] }[] = [];
  let agents: string[] = [];
  let rules: Rule[] = [];
  const flush = () => {
    if (agents.length) groups.push({ agents, rules });
    agents = [];
    rules = [];
  };
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const split = line.indexOf(":");
    if (split < 0) continue;
    const key = line.slice(0, split).trim().toLowerCase();
    const value = line.slice(split + 1).trim();
    if (key === "user-agent") {
      if (rules.length) flush();
      agents.push(value.toLowerCase());
    } else if (key === "allow" || key === "disallow") {
      rules.push({ allow: key === "allow", path: value });
    }
  }
  if (agents.length) groups.push({ agents, rules });
  return groups;
}

function pathMatches(path: string, rule: string): boolean {
  if (!rule) return false;
  const pattern = rule.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp("^" + pattern).test(path);
}

/** A captcha or a hard refusal. We do not try to get past it. */
export function crawlBlocked(status: number, body: string): boolean {
  if (status === 401 || status === 403 || status === 429) return true;
  const sample = body.slice(0, 2000).toLowerCase();
  return sample.includes("sgcaptcha") || sample.includes("cf-challenge") || sample.includes("just a moment");
}

/**
 * robots.txt decides the host. A captcha, 401, or 429 refuses the host.
 * A CDN 403 or a missing file is unreadable, so it is not a disallow: the catalog request still goes out,
 * and that response is kept only when it is a real page.
 */
export function hostRobotsAllow(status: number, body: string, userAgent: string, path: string): boolean {
  const sample = body.slice(0, 2000).toLowerCase();
  if (sample.includes("sgcaptcha") || sample.includes("cf-challenge") || sample.includes("just a moment")) return false;
  if (status === 401 || status === 429) return false;
  if (status !== 200) return true;
  return robotsAllows(body, userAgent, path);
}

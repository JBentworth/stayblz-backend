import {
  hipGeminiCacheKey,
  instantHipGeminiAnalysis,
  researchHipSections,
  type HipGeminiAnalysis,
  type HipGeminiFacts,
  type HipGeminiSection,
} from "./hipAnalysisGemini";

export type HipAnalysisJobStatus = "running" | "done";

export type HipAnalysisJobView = {
  jobId: string;
  jobStatus: HipAnalysisJobStatus;
  pendingSections: HipGeminiSection[];
  analysis: HipGeminiAnalysis;
  cached: boolean;
  inputTokens: number;
  outputTokens: number;
  sectionsFound: number;
  hipId: string;
  saleId: string;
};

type Job = HipAnalysisJobView & {
  userId: string;
  cacheKey: string;
  expires: number;
};

const JOB_TTL_MS = 10 * 60_000;
const jobs = new Map<string, Job>();
const byCache = new Map<string, string>();

function sweep() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.expires > now) continue;
    jobs.delete(id);
    if (byCache.get(job.cacheKey) === id) byCache.delete(job.cacheKey);
  }
}

export function clearHipAnalysisJobs() {
  jobs.clear();
  byCache.clear();
}

export function readHipAnalysisJob(jobId: string, userId: string): HipAnalysisJobView | null {
  sweep();
  const job = jobs.get(jobId);
  if (!job || job.userId !== userId) return null;
  return job;
}

export function startHipAnalysisJob(userId: string, facts: HipGeminiFacts): HipAnalysisJobView {
  sweep();
  const cacheKey = hipGeminiCacheKey(facts);
  const existingId = byCache.get(cacheKey);
  const existing = existingId ? jobs.get(existingId) : null;
  if (existing && existing.userId === userId && existing.expires > Date.now()) return existing;

  const job: Job = {
    jobId: crypto.randomUUID(),
    userId,
    cacheKey,
    jobStatus: "running",
    pendingSections: ["raceRecord", "dams", "familySales", "estimatedValue"],
    analysis: instantHipGeminiAnalysis(facts),
    cached: false,
    inputTokens: 0,
    outputTokens: 0,
    sectionsFound: 0,
    hipId: facts.hipId ?? "",
    saleId: facts.saleId ?? "",
    expires: Date.now() + JOB_TTL_MS,
  };
  jobs.set(job.jobId, job);
  byCache.set(cacheKey, job.jobId);

  void researchHipSections(facts, job.analysis, (analysis, section) => {
    job.analysis = analysis;
    job.pendingSections = job.pendingSections.filter((item) => item !== section);
  })
    .then((live) => {
      if (live) {
        job.analysis = live.analysis;
        job.inputTokens = live.inputTokens;
        job.outputTokens = live.outputTokens;
        job.sectionsFound = live.sectionsFound;
      }
      job.pendingSections = [];
      job.jobStatus = "done";
      job.expires = Date.now() + JOB_TTL_MS;
    })
    .catch(() => {
      job.pendingSections = [];
      job.jobStatus = "done";
    });

  return job;
}

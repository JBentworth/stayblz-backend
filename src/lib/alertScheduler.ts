/**
 * Time-based engagement alerts. One EC2 instance (pm2 instances: 1). Each send uses a
 * dedupe key, so a restart does not repeat it. ALERT_SCHEDULER=off stops the timer.
 */
import { alertSchedulerOn } from "./alertFlags";
import { waitWhileRequestsRun } from "./dbGate";
import { flushAlertBundles } from "./alertEngine";
import { runPaywallWinback } from "./paywallWinback";
import {
  runLiveRacingAlerts,
  runNewMemberDigest,
  runNominationDueAlerts,
  runPushNudges,
  runResultsReady,
  runWeekSummary,
  runWelcomeSeries,
  runWinBack,
} from "./alertTriggers";

let timer: NodeJS.Timeout | null = null;
let running = false;

export async function runAlertPass(now = Date.now()) {
  if (running) return 0;
  running = true;
  let n = 0;
  try {
    n += await flushAlertBundles(now);
    n += await runLiveRacingAlerts(now);
    n += await runWelcomeSeries(now);
    n += await runNewMemberDigest(now);
    n += await runResultsReady(now);
    n += await runNominationDueAlerts(now);
    n += await runWinBack(now);
    n += await runPaywallWinback(now);
    n += await runWeekSummary(now);
    n += await runPushNudges(now);
  } catch {
    /* A missed pass is retried on the next interval. */
  } finally {
    running = false;
  }
  return n;
}

export function startAlertScheduler(): boolean {
  if (timer || !alertSchedulerOn()) return false;
  const tick = () => void waitWhileRequestsRun().then(() => runAlertPass()).catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 5 * 60_000);
    timer.unref();
  }, 45_000);
  timer.unref();
  return true;
}

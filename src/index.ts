// Must be first: fills process.env from .env (local) or Render's Secret File before the app loads.
import './lib/loadEnv';
import { app } from './app';
import { startEventLoopLagMonitor } from './lib/eventLoopLag';
import { installProcessGuards } from './lib/processGuards';

installProcessGuards();

const port = Number(process.env.PORT ?? 4000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

function later(ms: number, work: () => Promise<void> | void) {
  const timer = setTimeout(() => {
    void Promise.resolve().then(work).catch((error) => {
      console.error('Background start failed:', error instanceof Error ? error.message : 'unknown');
    });
  }, ms);
  if (typeof timer.unref === 'function') timer.unref();
}

async function startLightSchedulers() {
  const [
    { logFfmpeg },
    { pushConfig },
    { relayConfigured },
    { deliveryReadiness },
    { startRacingSchedule },
    { startRaceMoneyBackfill },
    { startBillingSchedule },
    { startFormFavSync },
    { startFormFavHistory },
    { startFormFavCapture },
    { startEntriesAhead },
    { startResultsArchive },
    { startChatSchedule },
    { startPaddockReminders },
    { startTaskReminders },
    { startNominationReminders },
    { startWeeklyDigest },
    { startOnboardingNudges },
    { startAlertScheduler },
    { startPreRaceAlerts },
    { startCollectionsAutopilot },
    { startBarnAssistantSchedules },
    { startHubRefresh },
    { startMembershipReminders },
    { startWorkoutIngest },
    { startAuctionSchedule },
    { onCalendarPass, startPublicCalendarSchedule },
    { runHouseCatalogs },
    { startMeetingsWarm },
    { startUpdatesFeedWarm },
    { startGlobalAssistantLearning },
    { startHipAnalysisPrewarm },
    { startChallengeSchedule },
    { startReproReminders },
    { startReproDailySummary },
  ] = await Promise.all([
    import('./lib/workoutTranscode.js'),
    import('./lib/push.js'),
    import('./lib/paddock.js'),
    import('./lib/deliveryReadiness.js'),
    import('./lib/racingFeed/pull.js'),
    import('./lib/raceMoneySync.js'),
    import('./lib/billing/schedule.js'),
    import('./lib/formFavSync.js'),
    import('./lib/formFavHistory.js'),
    import('./lib/formFavCapture.js'),
    import('./lib/entriesAhead.js'),
    import('./lib/resultsArchive.js'),
    import('./lib/chatSchedule.js'),
    import('./lib/paddockReminders.js'),
    import('./lib/teamTaskReminders.js'),
    import('./lib/nominationReminders.js'),
    import('./lib/weeklyDigest.js'),
    import('./lib/onboardingNudges.js'),
    import('./lib/alertScheduler.js'),
    import('./lib/preRaceAlerts.js'),
    import('./lib/collectionsJob.js'),
    import('./lib/barnAssistantSchedules.js'),
    import('./lib/nominationHubRefresh.js'),
    import('./lib/membershipReminders.js'),
    import('./lib/workoutIngest.js'),
    import('./lib/auction/schedule.js'),
    import('./lib/auction/publicCalendar.js'),
    import('./lib/auction/hipSync.js'),
    import('./lib/formFav.js'),
    import('./routes/updates.js'),
    import('./lib/globalAssistantLearn.js'),
    import('./lib/hipAnalysisPrewarm.js'),
    import('./lib/challenge/sync.js'),
    import('./lib/reproReminders.js'),
    import('./lib/reproDailySummary.js'),
  ]);

  logFfmpeg();
  if (startMeetingsWarm()) console.log('Stayblz Data meetings warm-up on.');
  if (startUpdatesFeedWarm()) console.log('Updates feed warm-up on.');
  if (pushConfig()) console.log('Web Push on (alerts reach phones and computers while Stayblz is closed).');
  else console.warn('WARNING: Web Push is OFF (the PUSH_VAPID_* settings are missing). Add the SAME pair as before: docs/notifications.md.');
  if (!relayConfigured()) console.warn('WARNING: Paddock call relay is OFF (PADDOCK_TURN_*): calls between some networks will not connect. docs/production-config.md.');
  const delivery = deliveryReadiness();
  if (delivery.email.configured) console.log('Email delivery configured.');
  else console.warn('WARNING: Email delivery is OFF (email provider settings are missing).');
  if (delivery.sms.configured) console.log('SMS delivery configured.');
  else console.warn('WARNING: SMS delivery is OFF (Telnyx key, public key, messaging profile, or from number is missing).');
  if (startRacingSchedule()) console.log('Racing data schedule on (The Racing API).');
  if (startRaceMoneyBackfill()) console.log('Race purse and claiming prices refresh on recent cards.');
  if (startBillingSchedule()) console.log('Billing schedule on.');
  if (startEntriesAhead()) console.log('Entries ahead schedule on (every 30 minutes).');
  if (startResultsArchive()) console.log('Results archive schedule on (today every 4 minutes).');
  if (startChatSchedule()) console.log('Chat schedule on.');
  if (startMembershipReminders()) console.log('Registry membership reminders on.');
  if (startPaddockReminders()) console.log('Paddock reminders on.');
  if (startTaskReminders()) console.log('Team task reminders on.');
  if (startNominationReminders()) console.log('Nomination reminders on.');
  if (startWeeklyDigest()) console.log('Weekly racing digest on (Monday, 8:00 AM Denver).');
  if (startOnboardingNudges()) console.log('Onboarding return nudges on (Day 1 and Day 3, opted-in members only).');
  if (startAlertScheduler()) console.log('Engagement alerts on (quiet hours, push cap, win-back, weekly summary).');
  if (startPreRaceAlerts()) console.log('Pre-race alerts on (10-minute followed-horse window).');
  if (startCollectionsAutopilot()) console.log('Collections autopilot on.');
  if (startBarnAssistantSchedules()) console.log('Anna monthly billing schedules on.');
  if (startHubRefresh()) console.log('Nominations hub refresh on (Monday and Thursday, 3:00 AM Denver).');
  if (startWorkoutIngest()) console.log('Workout video ingest on (daily).');
  if (startAuctionSchedule()) console.log('Auction ingest schedule on (no sale runs by itself).');
  onCalendarPass(() => runHouseCatalogs());
  if (startPublicCalendarSchedule()) console.log('Public auction calendar checks once a day.');
  if (startGlobalAssistantLearning()) console.log('Stayblz AI global assistant learning on (daily).');
  if (startHipAnalysisPrewarm()) console.log('Keeneland January hip analysis cache warm on.');
  if (startChallengeSchedule()) console.log('Challenge standings refresh on (Stayblz race results).');
  if (startReproReminders()) console.log('Reproduction reminders on.');
  if (startReproDailySummary()) console.log('Reproduction daily foaling summaries on.');
  {
    const { startHorseHandoffReminders } = await import('./lib/horseHandoffs.js');
    if (startHorseHandoffReminders()) console.log('Horse handoff follow-ups on (24h, 72h, 7d until accepted).');
  }
  {
    const { startHorseWatchAlerts } = await import('./lib/horseWatchAlerts.js');
    if (startHorseWatchAlerts()) console.log('Horse watch group entry checks on (stored cards only, every 10 minutes).');
  }
  {
    const { startBarnWatchWatchdog } = await import('./lib/barnWatchWatchdog.js');
    if (startBarnWatchWatchdog()) console.log('Barn Watch dead-man and daily test checks on (every 30 seconds).');
    const { flushStandbyBarnWatchDeliveries } = await import('./lib/barnWatchEscalation.js');
    await flushStandbyBarnWatchDeliveries();
  }
  {
    const { startKeenelandCatalogLoader } = await import('./lib/auction/keenelandCatalogLoader.js');
    if (startKeenelandCatalogLoader()) console.log('Keeneland catalog loader on.');
  }
  {
    const { startHorsePublicBackfill } = await import('./lib/horsePublicBackfill.js');
    if (startHorsePublicBackfill()) console.log('Horse public lookup backfill on.');
  }

  later(4_000, async () => {
    const { startJamesonBackfill } = await import('./lib/jamesonBackfill.js');
    if (startJamesonBackfill()) console.log('Jameson feedback backfill on.');
  });

  later(15_000, async () => {
    const { enqueueWarmJob } = await import('./lib/bootQueue.js');
    enqueueWarmJob('formfav-index-start', async () => {
      const { startFormFavIndex } = await import('./lib/formFavIndex.js');
      void import('./lib/formFav.js').then(({ settleRaceData }) => settleRaceData());
      if (startFormFavIndex()) {
        console.log('FormFav index schedule on.');
        startFormFavSync();
        if (startFormFavHistory()) console.log('FormFav race history on.');
        if (startFormFavCapture()) console.log('FormFav card capture on.');
      }
    });
  });
}

async function startHeavyWarmups() {
  const { enqueueWarmJob } = await import('./lib/bootQueue.js');
  later(5_000, async () => {
    enqueueWarmJob('claim-game-start', async () => {
      const { startClaimBoardWarm } = await import('./lib/claimGame.js');
      if (startClaimBoardWarm()) console.log('Claim Game board warm-up on.');
    });
  });
  later(8_000, async () => {
    enqueueWarmJob('catalog-start', async () => {
      const { startCatalogWarm } = await import('./lib/catalogWarm.js');
      if (startCatalogWarm()) console.log('Public catalog warm-up on.');
    });
  });
  later(11_000, async () => {
    enqueueWarmJob('briefing-start', async () => {
      const { startRaceBriefingScoring } = await import('./lib/stayblzAiOutcomes.js');
      if (startRaceBriefingScoring()) console.log('Stayblz AI race briefing scoring on.');
    });
  });
  later(14_000, async () => {
    enqueueWarmJob('racing-overview-start', async () => {
      const { startRacingOverviewWarm } = await import('./routes/publicRacing.js');
      if (startRacingOverviewWarm()) console.log('Racing overview warm-up on.');
    });
  });
  later(17_000, async () => {
    enqueueWarmJob('challenge-start', async () => {
      const { startChallengeWarm } = await import('./lib/challenge/warm.js');
      if (startChallengeWarm()) console.log('Challenge read warm-up on.');
    });
  });
  later(20_000, async () => {
    enqueueWarmJob('horse-career-start', async () => {
      const { startHorseCareerPrefetch } = await import('./lib/horseCareerPrefetch.js');
      if (startHorseCareerPrefetch()) console.log('Horse career prefetch on.');
    });
  });
  later(23_000, async () => {
    enqueueWarmJob('pedigree-start', async () => {
      const { startClaimPedigreeEnrich } = await import('./lib/claimPedigreeEnrich.js');
      if (startClaimPedigreeEnrich()) console.log('Claim Game pedigree enricher on.');
    });
  });
}

// Node's 5s keep-alive closes sockets nginx still wants to reuse, which drops SSE
// and long-polls together (ERR_CONNECTION_CLOSED). Stay above the proxy idle window.
const server = app.listen(port, '0.0.0.0', () => {
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.timeout = 0;
  console.log(`Stayblz API running on port ${port}`);
  startEventLoopLagMonitor();
  void import('./lib/barnWatchCache.js').then(({ startBarnWatchMemLog }) => {
    startBarnWatchMemLog();
  });
  // Open the port first. Schedulers and warm-ups load after /api/health can answer,
  // and only on the process that holds the foaling-job lease.
  setImmediate(() => {
    void import('./lib/jobSupervisor.js').then(({ startJobSupervisor }) => startJobSupervisor(async () => {
      await startLightSchedulers();
      await startHeavyWarmups();
    })).catch((error) => {
      console.error('Background start failed:', error instanceof Error ? error.message : 'unknown');
    });
  });
});

// PM2 sends SIGINT on stop. Stop taking new connections, release the job lease,
// and let in-flight requests and Barn Watch playlist polls finish.
let shuttingDown = false;
function drainTimeoutMs() {
  const raw = Number(process.env.STAYBLZ_DRAIN_MS);
  if (Number.isFinite(raw) && raw >= 1000) return raw;
  return 20_000;
}
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Stayblz API shutting down (${signal})`);
  void import('./lib/jobSupervisor.js').then(({ stopJobSupervisor }) => {
    stopJobSupervisor();
  }).catch(() => undefined);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), drainTimeoutMs()).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGUSR2', () => {
  void import('./lib/jobSupervisor.js').then(({ handOverJobLease }) => {
    if (handOverJobLease()) console.log('Stayblz job lease released for handover');
  }).catch((error) => {
    console.error('Job lease handover failed:', error instanceof Error ? error.message : 'unknown');
  });
});

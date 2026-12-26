// Must be first: fills process.env from .env (local) or Render's Secret File before the app loads.
import './lib/loadEnv';
import { app } from './app';
import { startRacingSchedule } from './lib/racingFeed/pull';
import { startRaceMoneyBackfill } from './lib/raceMoneySync';
import { startBillingSchedule } from './lib/billing/schedule';
import { startFormFavIndex } from './lib/formFavIndex';
import { startFormFavSync } from './lib/formFavSync';
import { startFormFavHistory } from './lib/formFavHistory';
import { startFormFavCapture } from './lib/formFavCapture';
import { startEntriesAhead } from './lib/entriesAhead';
import { startResultsArchive } from './lib/resultsArchive';
import { startChatSchedule } from './lib/chatSchedule';
import { startPaddockReminders } from './lib/paddockReminders';
import { startTaskReminders } from './lib/teamTaskReminders';
import { startNominationReminders } from './lib/nominationReminders';
import { startWeeklyDigest } from './lib/weeklyDigest';
import { startOnboardingNudges } from './lib/onboardingNudges';
import { startAlertScheduler } from './lib/alertScheduler';
import { startPreRaceAlerts } from './lib/preRaceAlerts';
import { startCollectionsAutopilot } from './lib/collectionsJob';
import { startBarnAssistantSchedules } from './lib/barnAssistantSchedules';
import { startHubRefresh } from './lib/nominationHubRefresh';
import { startMembershipReminders } from './lib/membershipReminders';
import { startWorkoutIngest } from './lib/workoutIngest';
import { logFfmpeg } from './lib/workoutTranscode';
import { startAuctionSchedule } from './lib/auction/schedule';
import { onCalendarPass, startPublicCalendarSchedule } from './lib/auction/publicCalendar';
import { runHouseCatalogs } from './lib/auction/hipSync';
import { pushConfig } from './lib/push';
import { startCatalogWarm } from './lib/catalogWarm';
import { startClaimBoardWarm } from './lib/claimGame';
import { startMeetingsWarm } from './lib/formFav';
import { startRacingOverviewWarm } from './routes/publicRacing';
import { startUpdatesFeedWarm } from './routes/updates';
import { startClaimPedigreeEnrich } from './lib/claimPedigreeEnrich';
import { startRaceBriefingScoring } from './lib/stayblzAiOutcomes';
import { startGlobalAssistantLearning } from './lib/globalAssistantLearn';
import { startHipAnalysisPrewarm } from './lib/hipAnalysisPrewarm';
import { startHorseCareerPrefetch } from './lib/horseCareerPrefetch';
import { startChallengeSchedule } from './lib/challenge/sync';
import { startChallengeWarm } from './lib/challenge/warm';
import { startReproReminders } from './lib/reproReminders';
import { relayConfigured } from './lib/paddock';
import { deliveryReadiness } from './lib/deliveryReadiness';

const port = Number(process.env.PORT ?? 4000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}
// Node's 5s keep-alive closes sockets nginx still wants to reuse, which drops SSE
// and long-polls together (ERR_CONNECTION_CLOSED). Stay above the proxy idle window.
const server = app.listen(port, '0.0.0.0', () => {
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.timeout = 0;
  console.log(`Stayblz API running on port ${port}`);
  logFfmpeg();
  // Listen first so /api/health can answer while the Claim Game snapshot and other warm-ups start.
  if (startClaimBoardWarm()) console.log('Claim Game board warm-up on.');
  if (startMeetingsWarm()) console.log('Stayblz Data meetings warm-up on.');
  if (startRacingOverviewWarm()) console.log('Racing overview warm-up on.');
  if (startUpdatesFeedWarm()) console.log('Updates feed warm-up on.');
  // Phone/computer alerts while Stayblz is closed. Without the keys every push is silently skipped, so say it loudly
  // (production ran without them from 2026-11-27 after a host move, and nobody noticed for a week).
  if (pushConfig()) console.log('Web Push on (alerts reach phones and computers while Stayblz is closed).');
  else console.warn('WARNING: Web Push is OFF (the PUSH_VAPID_* settings are missing). Add the SAME pair as before: docs/notifications.md.');
  // Paddock calls between phones on mobile data / strict networks need a relay (2026-12-04: none on EC2).
  if (!relayConfigured()) console.warn('WARNING: Paddock call relay is OFF (PADDOCK_TURN_*): calls between some networks will not connect. docs/production-config.md.');
  const delivery = deliveryReadiness();
  if (delivery.email.configured) console.log('Email delivery configured.');
  else console.warn('WARNING: Email delivery is OFF (email provider settings are missing).');
  if (delivery.sms.configured) console.log('SMS delivery configured.');
  else console.warn('WARNING: SMS delivery is OFF (Telnyx key, public key, messaging profile, or from number is missing).');
  // Racing data from The Racing API while the server is awake (needs RACING_API_USERNAME/PASSWORD).
  if (startRacingSchedule()) console.log('Racing data schedule on (The Racing API).');
  if (startRaceMoneyBackfill()) console.log('Race purse and claiming prices refresh on recent cards.');
  // Renewals, retries, bank clearing and autopay (Stayblz Billing), every minute while awake.
  if (startBillingSchedule()) console.log('Billing schedule on.');
  // Stayblz Data's A–Z horses / jockeys / trainers from FormFav (needs FORMFAV_API_KEY). Full window every 30 min; race-day cards every 3 min.
  void import("./lib/formFav.js").then(({ settleRaceData }) => settleRaceData());
  if (startFormFavIndex()) {
    console.log('FormFav index schedule on.');
    // After each refresh: linked horses' details, race logs and alerts (Virtual Stayblz / owned horses).
    startFormFavSync();
    // After each refresh: finished days into the permanent race history (production, or FORMFAV_HISTORY=on).
    if (startFormFavHistory()) console.log('FormFav race history on.');
    // After each refresh: today's cards, predictions, track bias and results into the snapshot archive.
    if (startFormFavCapture()) console.log('FormFav card capture on.');
  }
  // Entries past FormFav's window, from Horse Racing Nation. Off unless FEATURE_ENTRIES_AHEAD=on.
  if (startEntriesAhead()) console.log('Entries ahead schedule on (every 30 minutes).');
  // Completed race charts for Stayblz Data Results. Off unless FEATURE_RESULTS_ARCHIVE=on.
  if (startResultsArchive()) console.log('Results archive schedule on (today every 4 minutes).');
  // Scheduled updates in Stayblz Chat (Philippine times), checked every minute while awake.
  if (startChatSchedule()) console.log('Chat schedule on.');
  if (startMembershipReminders()) console.log('Registry membership reminders on.');
  // Paddock: reminders before scheduled and repeating meetings, every minute.
  if (startPaddockReminders()) console.log('Paddock reminders on.');
  // Team tasks: due tomorrow / today / overdue alerts, every 15 minutes (Utah time, from 8 AM).
  if (startTaskReminders()) console.log('Team task reminders on.');
  if (startNominationReminders()) console.log('Nomination reminders on.');
  // Your racing week: Monday from 8:00 AM Denver, once per member per ISO week. pm2 instances: 1.
  if (startWeeklyDigest()) console.log('Weekly racing digest on (Monday, 8:00 AM Denver).');
  // Getting Started: Day 1 and Day 3 for members who turned alerts on and have not finished or dismissed setup.
  if (startOnboardingNudges()) console.log('Onboarding return nudges on (Day 1 and Day 3, opted-in members only).');
  if (startAlertScheduler()) console.log('Engagement alerts on (quiet hours, push cap, win-back, weekly summary).');
  if (startPreRaceAlerts()) console.log('Pre-race alerts on (10-minute followed-horse window).');
  if (startCollectionsAutopilot()) console.log('Collections autopilot on.');
  if (startBarnAssistantSchedules()) console.log('Anna monthly billing schedules on.');
  if (startHubRefresh()) console.log('Nominations hub refresh on (Monday and Thursday, 3:00 AM Denver).');
  if (startWorkoutIngest()) console.log('Workout video ingest on (daily).');
  // Auction catalogs stay manual unless AUCTION_INGEST_SCHEDULE=on, and even then a person starts each sale.
  if (startAuctionSchedule()) console.log('Auction ingest schedule on (no sale runs by itself).');
  onCalendarPass(() => runHouseCatalogs());
  if (startPublicCalendarSchedule()) console.log('Public auction calendar checks once a day.');
  if (startCatalogWarm()) console.log('Public catalog warm-up on.');
  if (startClaimPedigreeEnrich()) console.log('Claim Game pedigree enricher on.');
  if (startRaceBriefingScoring()) console.log('Stayblz AI race briefing scoring on.');
  if (startGlobalAssistantLearning()) console.log('Stayblz AI global assistant learning on (daily).');
  if (startHipAnalysisPrewarm()) console.log('Keeneland January hip analysis cache warm on.');
  if (startHorseCareerPrefetch()) console.log('Horse career prefetch on.');
  if (startChallengeSchedule()) console.log('Challenge standings refresh on (Stayblz race results).');
  if (startChallengeWarm()) console.log('Challenge read warm-up on.');
  if (startReproReminders()) console.log('Reproduction reminders on.');
});

/**
 * Suggested-reminder tick. Starts only when FEATURE_AI_PAYMENT_REMINDERS is exactly "on".
 * The tick drafts reminders for barns that turned reminders on. It sends only when that barn set the matching rule to Send automatically.
 */
import { aiPaymentRemindersOn } from "./features";
import { runReminderSweep } from "./paymentReminders";

let timer: ReturnType<typeof setInterval> | null = null;
let warned = false;

export function startPaymentReminders() {
  if (!aiPaymentRemindersOn() || timer) return false;
  const tick = async () => {
    if (!aiPaymentRemindersOn()) return;
    try {
      await runReminderSweep();
    } catch {
      if (!warned) {
        warned = true;
        console.error("[reminders] suggestion sweep skipped");
      }
    }
  };
  timer = setInterval(() => void tick(), 60 * 60_000);
  timer.unref?.();
  void tick();
  return true;
}

/**
 * Whether invoice and invite email/SMS can send. Booleans only: never a key, address, or prefix of one.
 */
import { normalizePhoneE164 } from "./sms";

export interface DeliveryReadiness {
  email: {
    provider: boolean;
    apiKey: boolean;
    from: boolean;
    configured: boolean;
  };
  sms: {
    provider: boolean;
    apiKey: boolean;
    publicKey: boolean;
    messagingProfile: boolean;
    fromNumber: boolean;
    configured: boolean;
  };
}

function present(value: string | undefined) {
  return !!(value ?? "").trim();
}

export function deliveryReadiness(env: NodeJS.ProcessEnv = process.env): DeliveryReadiness {
  const email = {
    provider: (env.EMAIL_PROVIDER ?? "").trim().toLowerCase() === "resend",
    apiKey: present(env.RESEND_API_KEY),
    from: present(env.EMAIL_FROM),
    configured: false,
  };
  email.configured = email.provider && email.apiKey && email.from;

  const sms = {
    provider: (env.SMS_PROVIDER ?? "").trim().toLowerCase() === "telnyx",
    apiKey: present(env.TELNYX_API_KEY),
    publicKey: present(env.TELNYX_PUBLIC_KEY),
    messagingProfile: present(env.TELNYX_MESSAGING_PROFILE_ID),
    fromNumber: !!normalizePhoneE164(env.TELNYX_FROM_NUMBER ?? ""),
    configured: false,
  };
  sms.configured = sms.apiKey && sms.publicKey && sms.messagingProfile && sms.fromNumber;

  return { email, sms };
}

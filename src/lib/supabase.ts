import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { databaseFetch } from './dbGate';

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;

if (!url || !key) {
  throw new Error('Missing Supabase environment variables');
}

const rawFetch = globalThis.fetch.bind(globalThis);
export const supabase = createClient(url, key, {
  global: { fetch: databaseFetch(rawFetch) },
  // PostgREST retries a GET 503 up to three times (1s, 2s, 4s). databaseFetch already retries one
  // fast failure. Leaving both on doubles a full pool. Timeouts stay a single attempt.
  db: { retry: false },
  auth: {
    persistSession: false,
    autoRefreshToken: false
  }
});

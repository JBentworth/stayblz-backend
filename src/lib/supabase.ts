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
  auth: {
    persistSession: false,
    autoRefreshToken: false
  }
});

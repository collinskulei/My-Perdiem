/**
 * @file Browser-side sign-in logging via the log_sign_in() RPC (see
 * supabase/migrations/0041_activity_logs.sql). On success the database
 * takes the actor from the session, never from these arguments. Logging
 * must never block or break a login, so errors are swallowed.
 */
import { supabase } from "@/lib/supabase/client";

export async function logSignIn(success: boolean, email: string, portal: string, method: "password" | "zoho" = "password") {
  try {
    await supabase.rpc("log_sign_in", { p_success: success, p_email: email, p_portal: portal, p_method: method });
  } catch {
    // ignore - activity logging is best-effort
  }
}

/** "super-admin", "master-admin", "apeiro-admin", or "recipient" for the landing page. */
export function currentPortalLabel(): string {
  const path = window.location.pathname.replace(/^\/+|\/+$/g, "");
  return path || "recipient";
}

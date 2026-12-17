/**
 * @file Writes "account" activity-log entries from API routes that act with
 * the service-role key (invite, delete, deactivate, Zoho sign-in). The
 * database triggers can't see who the admin is there (auth.uid() is null),
 * so these routes record the real actor themselves. See
 * supabase/migrations/0041_activity_logs.sql. Logging never blocks the
 * action: failures are only reported to the server console.
 */
import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

type Actor = { id: string; name?: string | null; email?: string | null; access_tier?: string | null; client_id?: string | null };

export async function logActivity(
  admin: SupabaseClient,
  entry: {
    actor: Actor | null;
    category: 'account' | 'sign_in';
    action: string;
    summary: string;
    clientId?: string | null;
    entityId?: string | null;
    entityLabel?: string | null;
    details?: Record<string, unknown>;
  }
) {
  const { error } = await admin.from('activity_logs').insert({
    actor_id: entry.actor?.id || null,
    actor_name: entry.actor?.name ?? null,
    actor_email: entry.actor?.email ?? null,
    actor_tier: entry.actor?.access_tier ?? 'unknown',
    client_id: entry.clientId ?? entry.actor?.client_id ?? null,
    category: entry.category,
    action: entry.action,
    entity_type: entry.category === 'account' ? 'participants' : null,
    entity_id: entry.entityId ?? null,
    entity_label: entry.entityLabel ?? null,
    summary: entry.summary,
    details: entry.details ?? null,
  });
  if (error) console.error('activity log insert failed:', error.message);
}

const TIER_LABEL: Record<string, string> = {
  master_admin: 'Master Admin',
  super_admin: 'Super Admin',
  client_admin: 'Organization Admin',
  client_user: 'Recipient',
};

export function tierLabel(tier: string | null | undefined) {
  return (tier && TIER_LABEL[tier]) ?? 'account';
}

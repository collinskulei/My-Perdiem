/**
 * @file Permanently deletes a Super Admin account (Master Admin only).
 *
 * Deletes the Supabase auth user, which cascades to the participants row
 * (0001_init.sql). Removing the auth user - not just the participants row -
 * is what lets the same email be invited again later.
 *
 * Safety rules:
 *   - caller must be master_admin; target must be super_admin; never self
 *   - refused if the account has its own per diem requests, because those
 *     would be cascade-deleted with it (demote instead to keep them)
 *   - documents.processed_by (no ON DELETE action) is cleared first so the
 *     document history stays and the delete isn't blocked
 * created_by/updated_by audit columns elsewhere are plain uuids with no
 * foreign key, so they keep the old id and need no change.
 */
import { NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseAdminClient } from '@/lib/supabase/admin-server';
import { logActivity } from '@/lib/activity-log-server';

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: targetId } = await params;

  const supabase = await createSupabaseServerClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  const { data: caller } = await supabase
    .from('participants')
    .select('id, name, email, access_tier, client_id')
    .eq('id', user.id)
    .single();
  if (caller?.access_tier !== 'master_admin') {
    return NextResponse.json({ error: 'Only Master Admin can delete a Super Admin' }, { status: 403 });
  }
  if (targetId === user.id) {
    return NextResponse.json({ error: 'You cannot delete your own account' }, { status: 400 });
  }

  const admin = createSupabaseAdminClient();

  const { data: target } = await admin
    .from('participants')
    .select('id, name, email, access_tier')
    .eq('id', targetId)
    .maybeSingle();
  if (!target) {
    return NextResponse.json({ error: 'Account not found' }, { status: 404 });
  }
  if (target.access_tier !== 'super_admin') {
    return NextResponse.json({ error: 'Only Super Admin accounts can be deleted here' }, { status: 403 });
  }

  const { count, error: countError } = await admin
    .from('perdiem_requests')
    .select('id', { count: 'exact', head: true })
    .eq('participant_id', targetId);
  if (countError) {
    return NextResponse.json({ error: countError.message }, { status: 500 });
  }
  if ((count ?? 0) > 0) {
    return NextResponse.json(
      { error: `This account has ${count} per diem request(s) of its own, which would be deleted too. Demote it instead.` },
      { status: 409 }
    );
  }

  const { error: docsError } = await admin
    .from('documents')
    .update({ processed_by: null })
    .eq('processed_by', targetId);
  if (docsError) {
    return NextResponse.json({ error: docsError.message }, { status: 500 });
  }

  const { error: deleteError } = await admin.auth.admin.deleteUser(targetId);
  if (deleteError) {
    return NextResponse.json({ error: deleteError.message }, { status: 500 });
  }

  await logActivity(admin, {
    actor: caller,
    category: 'account',
    action: 'delete_account',
    summary: `Deleted Super Admin ${target.name} (${target.email})`,
    entityId: targetId,
    entityLabel: target.name,
    details: { email: target.email, tier: target.access_tier },
  });

  return NextResponse.json({ success: true });
}

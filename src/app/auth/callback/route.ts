/**
 * @file OAuth redirect target for "Sign in with Zoho" on the /super-admin and
 * /master-admin portals. Zoho is a Supabase *custom OIDC provider* named
 * `custom:zoho`, configured in the Supabase dashboard (Authentication ->
 * Providers), not in code - same setup as the DCP Portal.
 *
 * Zoho sign-in never creates an account on its own: the person must already
 * have been invited (have a `participants` row), and Supabase links the Zoho
 * identity to that invited auth user by matching, confirmed email. Checks:
 *   1. email domain is in ZOHO_ALLOWED_DOMAINS (default: iacentre.co.ke)
 *   2. a participants row exists for this auth user (i.e. they were invited)
 *   3. not deactivated (participants.disabled_at is null)
 *   4. tier matches the portal they started from (master_admin passes any,
 *      mirroring the temporary bypass in admin-login-form.tsx)
 * Any failure signs the session out and returns to the portal with ?error=.
 * If Zoho produced a brand-new auth user with no participants row (an
 * uninvited person), that stray auth user is deleted.
 */
import { NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseAdminClient } from '@/lib/supabase/admin-server';
import { logActivity } from '@/lib/activity-log-server';

const PORTALS = {
  super_admin: { login: '/super-admin', home: '/super-admin/home' },
  master_admin: { login: '/master-admin', home: '/master-admin/home' },
} as const;
type Portal = keyof typeof PORTALS;

function allowedDomains(): string[] {
  return (process.env.ZOHO_ALLOWED_DOMAINS ?? 'iacentre.co.ke')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
}

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const portalParam = searchParams.get('portal');
  const portal: Portal = portalParam === 'master_admin' ? 'master_admin' : 'super_admin';
  const { login, home } = PORTALS[portal];

  const fail = (message: string) => {
    const url = new URL(login, origin);
    url.searchParams.set('error', message);
    return NextResponse.redirect(url);
  };

  const providerError = searchParams.get('error_description') ?? searchParams.get('error');
  if (providerError) return fail(providerError);

  const code = searchParams.get('code');
  if (!code) return fail('Zoho sign-in was cancelled or did not complete.');

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error || !data.user) return fail(error?.message ?? 'Zoho sign-in failed.');

  const user = data.user;
  const email = (user.email ?? '').toLowerCase();
  const domain = email.split('@')[1] ?? '';

  const admin = createSupabaseAdminClient();
  const { data: participant } = await admin
    .from('participants')
    .select('id, name, email, access_tier, client_id, disabled_at')
    .eq('id', user.id)
    .maybeSingle();

  const portalLabel = portal === 'master_admin' ? 'master-admin' : 'super-admin';

  const reject = async (message: string) => {
    await logActivity(admin, {
      actor: participant ?? { id: '', email },
      category: 'sign_in',
      action: 'sign_in_failed',
      summary: `Failed sign-in with Zoho (${portalLabel})`,
      details: { portal: portalLabel, method: 'zoho', reason: message },
    });
    await supabase.auth.signOut();
    // A Zoho sign-in with no matching invited account creates a fresh auth
    // user - remove it so uninvited people don't accumulate in auth.users.
    if (!participant) await admin.auth.admin.deleteUser(user.id);
    return fail(message);
  };

  if (!allowedDomains().includes(domain)) {
    return reject(`Zoho sign-in is restricted to ${allowedDomains().map((d) => '@' + d).join(', ')} accounts.`);
  }
  if (!participant) {
    return reject(
      'No invited account matches this Zoho email. Ask the Master Admin for an invite, and open the invite email link once before signing in with Zoho.'
    );
  }
  if (participant.disabled_at) {
    return reject('This account has been deactivated.');
  }
  if (participant.access_tier !== portal && participant.access_tier !== 'master_admin') {
    return reject('You do not have access to this portal.');
  }

  await logActivity(admin, {
    actor: participant,
    category: 'sign_in',
    action: 'sign_in',
    summary: `Signed in with Zoho (${portalLabel})`,
    details: { portal: portalLabel, method: 'zoho' },
  });

  return NextResponse.redirect(new URL(home, origin));
}

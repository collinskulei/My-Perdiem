/**
 * @file Master Admin's dedicated login portal - distinct from the
 * participant landing page and the Client/Super Admin portals.
 * Offers password and "Sign in with Zoho" (see src/app/auth/callback/route.ts).
 */
import { AdminLoginForm } from "@/components/admin-login-form";

export default async function MasterAdminLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  return (
    <div className="flex flex-col min-h-screen items-center justify-center bg-background p-4">
      <AdminLoginForm
        title="Master Admin"
        description="Sign in to manage Super Admins and everyone below."
        expectedTier="master_admin"
        redirectTo="/master-admin/home"
        zohoPortal="master_admin"
        initialError={error}
      />
    </div>
  );
}

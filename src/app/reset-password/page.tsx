/**
 * @file Sets a password from an emailed link. Two ways in:
 *   - Invite (admin invited this person): Supabase puts the session in the
 *     URL hash (#access_token=...&type=invite). The cookie-based browser
 *     client uses the PKCE flow and ignores hash tokens, so they are read
 *     and applied here with setSession(). Shown as "Welcome to Myperdiem".
 *   - Forgot Password: arrives as ?code=..., which the browser client
 *     exchanges on its own (detectSessionInUrl) - we just wait for it.
 * An expired/invalid link shows an error instead of spinning forever.
 */
"use client";

import { useState, useEffect, Suspense } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Loader2, Eye, EyeOff } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabase/client";
import * as supabaseDb from "@/lib/supabase/database";

type LinkState = "verifying" | "ready" | "invalid";

function PasswordInput({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <Input
          id={id}
          type={visible ? "text" : "password"}
          required
          autoComplete="new-password"
          className="pr-10"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2"
          onClick={() => setVisible((v) => !v)}
          tabIndex={-1}
        >
          {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          <span className="sr-only">{visible ? "Hide password" : "Show password"}</span>
        </Button>
      </div>
    </div>
  );
}

function ResetPasswordForm() {
  const router = useRouter();
  const { toast } = useToast();
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [linkState, setLinkState] = useState<LinkState>("verifying");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [isInvite, setIsInvite] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const markReady = () => !cancelled && setLinkState("ready");
    const markInvalid = (message: string) => {
      if (cancelled) return;
      setLinkError(message);
      setLinkState("invalid");
    };

    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const query = new URLSearchParams(window.location.search);
    if (hash.get("type") === "invite") setIsInvite(true);

    // Remove tokens from the address bar either way.
    if (window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }

    const linkErrorText = hash.get("error_description") ?? query.get("error_description");
    if (linkErrorText) {
      markInvalid(linkErrorText.replace(/\+/g, " "));
      return () => {
        cancelled = true;
      };
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY" || (session && event === "SIGNED_IN")) markReady();
    });

    const accessToken = hash.get("access_token");
    const refreshToken = hash.get("refresh_token");
    if (accessToken && refreshToken) {
      supabase.auth.setSession({ access_token: accessToken, refresh_token: refreshToken }).then(({ error }) => {
        if (error) markInvalid(error.message);
        else markReady();
      });
    } else {
      supabase.auth.getSession().then(({ data }) => {
        if (data.session) markReady();
      });
    }

    // Never spin forever: if no session shows up, the link is bad or used.
    const timeout = window.setTimeout(() => {
      supabase.auth.getSession().then(({ data }) => {
        if (!data.session) markInvalid("This link is invalid or has expired. Ask for a new invite or password reset link.");
      });
    }, 10000);

    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      subscription.unsubscribe();
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (password !== confirmPassword) {
      toast({ title: "Passwords do not match", description: "Please ensure your passwords match.", variant: "destructive" });
      return;
    }

    if (password.length < 6) {
      toast({ title: "Weak Password", description: "Password must be at least 6 characters long.", variant: "destructive" });
      return;
    }

    setIsSubmitting(true);
    try {
      const { data: updateData, error } = await supabase.auth.updateUser({ password });
      if (error) throw error;

      toast({
        title: isInvite ? "Password Set" : "Password Updated",
        description: isInvite ? "Welcome to Myperdiem." : "You can now log in with your new password.",
      });

      // Invited admins/participants already hold a valid session here -
      // send them straight to their own portal. Client Admins keep the
      // generic /admin dashboard: they can't read their client's slug here.
      const participant = updateData.user ? await supabaseDb.getParticipantById(updateData.user.id) : null;
      const destination =
        participant?.accessTier === "super_admin"
          ? "/super-admin/home"
          : participant?.accessTier === "master_admin"
            ? "/master-admin/home"
            : participant?.accessTier === "client_admin"
              ? "/admin"
              : "/dashboard";
      router.push(destination);
    } catch (error: any) {
      toast({
        title: isInvite ? "Could Not Set Password" : "Could Not Update Password",
        description: error.message,
        variant: "destructive",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const title = isInvite ? "Welcome to Myperdiem" : "Reset Your Password";
  const description =
    linkState === "verifying"
      ? "Verifying your link..."
      : linkState === "invalid"
        ? "This link can't be used."
        : isInvite
          ? "Please set your password."
          : "Enter a new password for your account.";

  return (
    <Card className="w-full max-w-sm mx-auto">
      <CardHeader className="text-center">
        <CardTitle className="text-2xl">{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <form onSubmit={handleSubmit}>
        <CardContent className="space-y-4">
          {linkState === "verifying" && (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          )}
          {linkState === "invalid" && (
            <p className="py-4 text-center text-sm text-destructive">{linkError}</p>
          )}
          {linkState === "ready" && (
            <>
              <PasswordInput
                id="password"
                label={isInvite ? "Password" : "New Password"}
                value={password}
                onChange={setPassword}
              />
              <PasswordInput
                id="confirmPassword"
                label={isInvite ? "Confirm Password" : "Confirm New Password"}
                value={confirmPassword}
                onChange={setConfirmPassword}
              />
            </>
          )}
        </CardContent>
        <CardFooter className="flex flex-col gap-4">
          {linkState !== "invalid" && (
            <Button type="submit" className="w-full" disabled={linkState !== "ready" || isSubmitting}>
              {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {isInvite ? "Set Password" : "Update Password"}
            </Button>
          )}
          <Link href="/" className="text-sm text-muted-foreground underline-offset-4 hover:underline">
            Return to Login
          </Link>
        </CardFooter>
      </form>
    </Card>
  );
}

export default function ResetPasswordPage() {
  return (
    <div className="flex flex-col min-h-screen items-center justify-center bg-background p-4">
      <Suspense fallback={
        <div className="w-full max-w-sm h-[420px] flex items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      }>
        <ResetPasswordForm />
      </Suspense>
      <footer className="py-4 text-center text-xs text-muted-foreground">
        Myperdiem provided by <Link href="https://www.tuque.africa" target="_blank" rel="noopener noreferrer" className="underline hover:text-primary">Tuque Consulting</Link>
      </footer>
    </div>
  );
}

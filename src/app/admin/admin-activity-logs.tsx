/**
 * @file Master Admin "Activity Logs" (Home → Manage → Activity Logs).
 * Reads public.activity_logs (0041_activity_logs.sql), which RLS lets only
 * master_admin read. Tabs split entries by the actor's tier at the time;
 * filters run server-side; rows expand to show old → new values. Entries
 * are purged after 12 months, so "Download Excel" exports everything that
 * matches the current tab and filters.
 */
"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Download, Loader2, RefreshCw } from "lucide-react";
import * as XLSX from "xlsx";
import { format } from "date-fns";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabase/client";
import * as supabaseDb from "@/lib/supabase/database";
import type { Client } from "@/lib/data";

type LogRow = {
  id: number;
  occurred_at: string;
  actor_name: string | null;
  actor_email: string | null;
  actor_tier: string;
  client_id: string | null;
  category: string;
  action: string;
  summary: string;
  details: Record<string, any> | null;
};

const PAGE_SIZE = 50;

const TIER_TABS = [
  { value: "all", label: "All", tiers: null },
  { value: "master_admin", label: "Master Admin", tiers: ["master_admin"] },
  { value: "super_admin", label: "Super Admin", tiers: ["super_admin"] },
  { value: "client_admin", label: "Organization Admin", tiers: ["client_admin"] },
  { value: "client_user", label: "Recipient", tiers: ["client_user"] },
  { value: "system", label: "System / Unknown", tiers: ["system", "unknown"] },
] as const;

const TIER_LABEL: Record<string, string> = {
  master_admin: "Master Admin",
  super_admin: "Super Admin",
  client_admin: "Organization Admin",
  client_user: "Recipient",
  system: "System",
  unknown: "Unknown",
};

const CATEGORIES = [
  { value: "any", label: "All actions" },
  { value: "sign_in", label: "Sign-ins" },
  { value: "create", label: "Created" },
  { value: "update", label: "Edited" },
  { value: "delete", label: "Deleted" },
  { value: "bulk", label: "Imports / bulk" },
  { value: "account", label: "Account actions" },
];

type Filters = { tab: string; from: string; to: string; clientId: string; category: string; search: string };

function buildQuery(f: Filters, withCount: boolean) {
  let q = supabase
    .from("activity_logs")
    .select("id, occurred_at, actor_name, actor_email, actor_tier, client_id, category, action, summary, details", withCount ? { count: "exact" } : undefined)
    .order("occurred_at", { ascending: false })
    .order("id", { ascending: false });
  const tiers = TIER_TABS.find((t) => t.value === f.tab)?.tiers;
  if (tiers) q = q.in("actor_tier", tiers as unknown as string[]);
  if (f.from) q = q.gte("occurred_at", new Date(`${f.from}T00:00:00`).toISOString());
  if (f.to) q = q.lt("occurred_at", new Date(new Date(`${f.to}T00:00:00`).getTime() + 86400000).toISOString());
  if (f.clientId !== "any") q = q.eq("client_id", f.clientId);
  if (f.category !== "any") q = q.eq("category", f.category);
  const term = f.search.trim().replace(/[%,()]/g, " ");
  if (term) q = q.or(`actor_name.ilike.%${term}%,actor_email.ilike.%${term}%,summary.ilike.%${term}%`);
  return q;
}

function formatValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function changesText(details: LogRow["details"]): string {
  const changes = details?.changes as Record<string, { from: unknown; to: unknown }> | undefined;
  if (changes) {
    return Object.entries(changes)
      .map(([k, c]) => `${k.replace(/_/g, " ")}: ${formatValue(c.from)} → ${formatValue(c.to)}`)
      .join("; ");
  }
  if (!details) return "";
  return Object.entries(details)
    .map(([k, v]) => `${k}: ${formatValue(v)}`)
    .join("; ");
}

function categoryBadge(row: LogRow) {
  if (row.action === "sign_in_failed") return <Badge variant="destructive">Failed sign-in</Badge>;
  const label = CATEGORIES.find((c) => c.value === row.category)?.label ?? row.category;
  return <Badge variant={row.category === "delete" ? "destructive" : "secondary"}>{label}</Badge>;
}

export function AdminActivityLogs() {
  const { toast } = useToast();
  const [clients, setClients] = useState<Client[]>([]);
  const [filters, setFilters] = useState<Filters>({ tab: "all", from: "", to: "", clientId: "any", category: "any", search: "" });
  const [searchInput, setSearchInput] = useState("");
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<LogRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  useEffect(() => {
    supabaseDb.getClients().then(setClients);
  }, []);

  // Debounce the search box.
  useEffect(() => {
    const t = setTimeout(() => setFilters((f) => (f.search === searchInput ? f : { ...f, search: searchInput })), 400);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    setPage(0);
  }, [filters]);

  const load = useCallback(async () => {
    setLoading(true);
    const { data, count, error } = await buildQuery(filters, true).range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
    setLoading(false);
    if (error) {
      toast({ title: "Could not load activity logs", description: error.message, variant: "destructive" });
      return;
    }
    setRows((data ?? []) as LogRow[]);
    setTotal(count ?? 0);
  }, [filters, page, toast]);

  useEffect(() => {
    load();
  }, [load]);

  const clientName = (id: string | null) => (id ? clients.find((c) => c.id === id)?.name ?? "—" : "—");

  const toggle = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const all: LogRow[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await buildQuery(filters, false).range(from, from + 999);
        if (error) throw error;
        all.push(...((data ?? []) as LogRow[]));
        if (!data || data.length < 1000) break;
      }
      const sheet = XLSX.utils.json_to_sheet(
        all.map((r) => ({
          Time: format(new Date(r.occurred_at), "yyyy-MM-dd HH:mm:ss"),
          Name: r.actor_name ?? "",
          Email: r.actor_email ?? "",
          Tier: TIER_LABEL[r.actor_tier] ?? r.actor_tier,
          Organization: clientName(r.client_id) === "—" ? "" : clientName(r.client_id),
          Category: r.action === "sign_in_failed" ? "Failed sign-in" : CATEGORIES.find((c) => c.value === r.category)?.label ?? r.category,
          Activity: r.summary,
          Details: changesText(r.details),
        }))
      );
      sheet["!cols"] = [{ wch: 20 }, { wch: 24 }, { wch: 30 }, { wch: 18 }, { wch: 22 }, { wch: 16 }, { wch: 60 }, { wch: 80 }];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, sheet, "Activity Logs");
      const tabLabel = TIER_TABS.find((t) => t.value === filters.tab)?.label ?? "All";
      XLSX.writeFile(wb, `activity-logs_${tabLabel.replace(/[^\w]+/g, "-")}_${format(new Date(), "yyyy-MM-dd")}.xlsx`);
    } catch (error: any) {
      toast({ title: "Download failed", description: error.message, variant: "destructive" });
    } finally {
      setDownloading(false);
    }
  };

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div>
          <CardTitle>Activity Logs</CardTitle>
          <CardDescription>
            Sign-ins, changes and account actions across every account. Entries are kept for 12 months — download to keep a copy.
          </CardDescription>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="icon" onClick={load} disabled={loading} aria-label="Refresh">
            <RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"} />
          </Button>
          <Button onClick={handleDownload} disabled={downloading || total === 0}>
            {downloading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
            Download Excel
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <Tabs value={filters.tab} onValueChange={(tab) => setFilters((f) => ({ ...f, tab }))}>
          <TabsList className="h-auto flex-wrap">
            {TIER_TABS.map((t) => (
              <TabsTrigger key={t.value} value={t.value}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1">
            <Label htmlFor="log-from">From</Label>
            <Input id="log-from" type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="log-to">To</Label>
            <Input id="log-to" type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
          </div>
          <div className="space-y-1">
            <Label>Organization</Label>
            <Select value={filters.clientId} onValueChange={(clientId) => setFilters((f) => ({ ...f, clientId }))}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="any">All organizations</SelectItem>
                {clients.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>Action</Label>
            <Select value={filters.category} onValueChange={(category) => setFilters((f) => ({ ...f, category }))}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CATEGORIES.map((c) => (
                  <SelectItem key={c.value} value={c.value}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="log-search">Search</Label>
            <Input id="log-search" placeholder="Name, email or activity" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} />
          </div>
        </div>

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>Time</TableHead>
              <TableHead>Who</TableHead>
              <TableHead>Tier</TableHead>
              <TableHead>Organization</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Activity</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="py-8 text-center">
                  <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
                </TableCell>
              </TableRow>
            ) : rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                  No activity matches these filters.
                </TableCell>
              </TableRow>
            ) : (
              rows.map((r) => {
                const hasDetails = !!r.details && Object.keys(r.details).length > 0;
                const isOpen = expanded.has(r.id);
                const changes = r.details?.changes as Record<string, { from: unknown; to: unknown }> | undefined;
                return (
                  <Fragment key={r.id}>
                    <TableRow className={hasDetails ? "cursor-pointer" : undefined} onClick={() => hasDetails && toggle(r.id)}>
                      <TableCell>
                        {hasDetails && (isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{format(new Date(r.occurred_at), "dd MMM yyyy, HH:mm")}</TableCell>
                      <TableCell>
                        <div className="font-medium">{r.actor_name ?? "—"}</div>
                        {r.actor_email && <div className="text-xs text-muted-foreground">{r.actor_email}</div>}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{TIER_LABEL[r.actor_tier] ?? r.actor_tier}</TableCell>
                      <TableCell>{clientName(r.client_id)}</TableCell>
                      <TableCell>{categoryBadge(r)}</TableCell>
                      <TableCell>{r.summary}</TableCell>
                    </TableRow>
                    {isOpen && hasDetails && (
                      <TableRow className="bg-muted/40 hover:bg-muted/40">
                        <TableCell />
                        <TableCell colSpan={6}>
                          {changes ? (
                            <table className="text-sm">
                              <thead>
                                <tr className="text-left text-muted-foreground">
                                  <th className="pr-6 font-medium">Field</th>
                                  <th className="pr-6 font-medium">Before</th>
                                  <th className="font-medium">After</th>
                                </tr>
                              </thead>
                              <tbody>
                                {Object.entries(changes).map(([k, c]) => (
                                  <tr key={k} className="align-top">
                                    <td className="pr-6 capitalize">{k.replace(/_/g, " ")}</td>
                                    <td className="pr-6 break-all">{formatValue(c.from)}</td>
                                    <td className="break-all">{formatValue(c.to)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          ) : (
                            <p className="text-sm text-muted-foreground">{changesText(r.details)}</p>
                          )}
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })
            )}
          </TableBody>
        </Table>

        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            {total.toLocaleString()} entr{total === 1 ? "y" : "ies"}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setPage((p) => p - 1)} disabled={page === 0 || loading}>
              Previous
            </Button>
            <span>
              Page {page + 1} of {pageCount}
            </span>
            <Button variant="outline" size="sm" onClick={() => setPage((p) => p + 1)} disabled={page + 1 >= pageCount || loading}>
              Next
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

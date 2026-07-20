import {
  useQuery,
  useMutation,
  useQueryClient,
  queryOptions,
  keepPreviousData,
} from "@tanstack/react-query";
import { api, handleResponse, ApiError } from "./api";

// Import types from backend
import type { Waitlist as DbWaitlist, Signup as DbSignup } from "@d4mr/0list-api/schema";
import type { CustomField } from "@d4mr/0list-api/types";

// ============ Query Keys ============

export const queryKeys = {
  config: ["config"] as const,
  auth: ["auth"] as const,
  waitlists: ["waitlists"] as const,
  waitlist: (id: string) => ["waitlists", id] as const,
  signups: (waitlistId: string, params?: SignupsParams) =>
    ["waitlists", waitlistId, "signups", params] as const,
  stats: (waitlistId: string, params?: StatsParams) =>
    ["waitlists", waitlistId, "stats", params] as const,
  dashboardStats: (params?: StatsParams) => ["dashboard", "stats", params] as const,
  campaigns: ["campaigns"] as const,
  campaign: (key: string) => ["campaigns", key] as const,
  campaignMessages: (key: string) => ["campaigns", key, "messages"] as const,
};

// ============ Types ============

// Re-export backend types with serialized dates (API returns ISO strings, not Date objects)
export interface Waitlist extends Omit<DbWaitlist, "createdAt" | "updatedAt"> {
  createdAt: string;
  updatedAt: string;
}

export interface Signup extends Omit<DbSignup, "createdAt" | "confirmedAt"> {
  createdAt: string;
  confirmedAt: string | null;
}

export interface WaitlistWithCounts {
  id: string;
  name: string;
  slug: string;
  logoUrl: string | null;
  primaryColor: string | null;
  createdAt: string;
  signupCount: number;
  confirmedCount: number;
}

export type { CustomField };

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface StatsParams {
  from?: string;
  to?: string;
  compare?: boolean;
}

export interface WaitlistStats {
  period: { from: string; to: string };
  counts: {
    current: { total: number; pending: number; confirmed: number; invited: number };
    previous: { total: number; pending: number; confirmed: number; invited: number };
    allTime: { total: number; pending: number; confirmed: number; invited: number };
    change: { total: number; confirmed: number };
  };
  todaySignups: number;
  confirmationRate: { current: number; previous: number; change: number };
  dailySignups: { date: string; count: number; confirmed: number }[];
  hourlyDistribution: { hour: number; count: number }[];
  sources: { source: string; count: number; confirmed: number; rate: number }[];
}

export interface DashboardStats {
  period: { from: string; to: string };
  overview: {
    waitlists: number;
    signups: { current: number; previous: number; allTime: number; change: number };
    confirmed: { current: number; previous: number; allTime: number; change: number };
    confirmationRate: { current: number; previous: number; change: number };
  };
  dailySignups: { date: string; count: number; confirmed: number }[];
  topWaitlists: {
    id: string;
    name: string;
    slug: string;
    primaryColor: string | null;
    signups: number;
    confirmed: number;
    rate: number;
  }[];
  sources: { source: string; count: number }[];
}

export interface SignupsParams {
  page?: number;
  limit?: number;
  search?: string;
  status?: "pending" | "confirmed" | "invited";
  sort?: string;
  order?: "asc" | "desc";
}

export interface AuthResponse {
  authenticated: boolean;
  user?: { email: string };
  cfAccessConfigured: boolean;
  transactionalEmailEnabled: boolean;
  /** Client-side only: the edge Access app intercepted the status probe,
   * meaning Access is active but there is no Access session yet. */
  edgeIntercepted?: boolean;
}

export interface ConfigResponse {
  demoMode: boolean;
}

// ============ Config Queries ============

export const configQueryOptions = queryOptions({
  queryKey: queryKeys.config,
  queryFn: async () => {
    const res = await api.config.$get();
    return handleResponse<ConfigResponse>(res);
  },
  staleTime: Infinity, // Config doesn't change during session
  retry: false,
});

export function useConfig() {
  return useQuery(configQueryOptions);
}

// ============ Auth Queries ============

export const authQueryOptions = queryOptions({
  queryKey: queryKeys.auth,
  queryFn: async (): Promise<AuthResponse> => {
    // Plain fetch with redirect: "manual" instead of the RPC client: when an
    // edge Access app fronts /api/admin/*, this request 302s to the Access
    // login page. Following that redirect cross-origin makes fetch throw,
    // which is indistinguishable from "Access not configured". An opaque
    // redirect here means Access is active and there is no session yet.
    const res = await fetch("/api/admin/auth", {
      credentials: "include",
      redirect: "manual",
    });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      return {
        authenticated: false,
        cfAccessConfigured: true,
        transactionalEmailEnabled: false,
        edgeIntercepted: true,
      };
    }
    return handleResponse<AuthResponse>(res);
  },
  staleTime: 5 * 60 * 1000, // 5 minutes
  retry: false,
});

export function useAuth() {
  return useQuery(authQueryOptions);
}

// ============ Waitlist Queries ============

export const waitlistsQueryOptions = queryOptions({
  queryKey: queryKeys.waitlists,
  queryFn: async () => {
    const res = await api.admin.waitlists.$get();
    return handleResponse<{ waitlists: WaitlistWithCounts[] }>(res);
  },
});

export function useWaitlists() {
  return useQuery(waitlistsQueryOptions);
}

export function waitlistQueryOptions(id: string) {
  return queryOptions({
    queryKey: queryKeys.waitlist(id),
    queryFn: async () => {
      const res = await api.admin.waitlists[":id"].$get({
        param: { id },
      });
      return handleResponse<{ waitlist: Waitlist }>(res);
    },
    enabled: !!id,
  });
}

export function useWaitlist(id: string) {
  return useQuery(waitlistQueryOptions(id));
}

export function useCreateWaitlist() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: { name: string }) => {
      const res = await api.admin.waitlists.$post({
        json: data,
      });
      return handleResponse<{ waitlist: Waitlist }>(res);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.waitlists });
    },
  });
}

export function useUpdateWaitlist() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Partial<Waitlist> }) => {
      const res = await api.admin.waitlists[":id"].$patch({
        param: { id },
        json: data,
      });
      return handleResponse<{ waitlist: Waitlist }>(res);
    },
    onSuccess: (_, { id }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.waitlist(id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.waitlists });
    },
  });
}

export function useDeleteWaitlist() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const res = await api.admin.waitlists[":id"].$delete({
        param: { id },
      });
      return handleResponse<{ success: boolean }>(res);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.waitlists });
    },
  });
}

// ============ Signups Queries ============

export function signupsQueryOptions(waitlistId: string, params: SignupsParams = {}) {
  return queryOptions({
    queryKey: queryKeys.signups(waitlistId, params),
    queryFn: async () => {
      const res = await api.admin.waitlists[":id"].signups.$get({
        param: { id: waitlistId },
        query: params as Record<string, string>,
      });
      return handleResponse<{ signups: Signup[]; pagination: Pagination }>(res);
    },
    enabled: !!waitlistId,
  });
}

export function useSignups(waitlistId: string, params: SignupsParams = {}) {
  return useQuery(signupsQueryOptions(waitlistId, params));
}

export function useUpdateSignupStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      waitlistId,
      signupId,
      status,
    }: {
      waitlistId: string;
      signupId: string;
      status: "pending" | "confirmed" | "invited";
    }) => {
      const res = await api.admin.waitlists[":id"].signups[":signupId"].$patch({
        param: { id: waitlistId, signupId },
        json: { status },
      });
      return handleResponse<{ signup: Signup }>(res);
    },
    onSuccess: (_, { waitlistId }) => {
      queryClient.invalidateQueries({
        queryKey: ["waitlists", waitlistId, "signups"],
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.stats(waitlistId),
      });
    },
  });
}

// ============ Stats Queries ============

export function statsQueryOptions(waitlistId: string, params: StatsParams = {}) {
  return queryOptions({
    queryKey: queryKeys.stats(waitlistId, params),
    queryFn: async () => {
      const res = await api.admin.waitlists[":id"].stats.$get({
        param: { id: waitlistId },
        query: {
          from: params.from,
          to: params.to,
          compare: params.compare ? "true" : undefined,
        },
      });
      return handleResponse<WaitlistStats>(res);
    },
    enabled: !!waitlistId,
    staleTime: 30 * 1000, // 30 seconds
    placeholderData: keepPreviousData, // Keep showing old data while fetching new
  });
}

export function useStats(waitlistId: string, params: StatsParams = {}) {
  return useQuery(statsQueryOptions(waitlistId, params));
}

export function dashboardStatsQueryOptions(params: StatsParams = {}) {
  return queryOptions({
    queryKey: queryKeys.dashboardStats(params),
    queryFn: async () => {
      const res = await api.admin.stats.$get({
        query: {
          from: params.from,
          to: params.to,
          compare: params.compare ? "true" : undefined,
        },
      });
      return handleResponse<DashboardStats>(res);
    },
    staleTime: 30 * 1000, // 30 seconds
    placeholderData: keepPreviousData, // Keep showing old data while fetching new
  });
}

export function useDashboardStats(params: StatsParams = {}) {
  return useQuery(dashboardStatsQueryOptions(params));
}

// ============ Campaigns ============
// Campaigns are defined in code; these read the top-level admin campaign API.
// Raw fetch (not the Hono RPC client) — robust against RPC type inference and
// fully typed via the response interfaces below.
const ADMIN_BASE = "/api/admin";

async function adminGet<T>(path: string): Promise<T> {
  const res = await fetch(`${ADMIN_BASE}/${path}`, { credentials: "include" });
  return handleResponse<T>(res);
}

async function adminPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${ADMIN_BASE}/${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return handleResponse<T>(res);
}

export type CampaignKind = "transactional" | "bulk";

export interface CampaignSummary {
  key: string;
  name: string;
  kind: CampaignKind;
  subject: string;
  lists: string[];
  trigger: string;
  sent: number;
  failed: number;
  undeliverable: number;
  opened: number;
  clicked: number;
}

export interface CampaignDetail {
  campaign: {
    key: string;
    name: string;
    kind: CampaignKind;
    subject: string;
    preheader: string | null;
    lists: string[];
    trigger: string;
  };
  remaining: number;
  missingLists: string[];
  stats: {
    sent: number;
    failed: number;
    undeliverable: number;
    opened: number;
    clicked: number;
    unsubscribed: number;
  };
}

/** Absolute URL for the campaign live-preview iframe (server-rendered HTML). */
export function getCampaignPreviewUrl(key: string, waitlist?: string): string {
  const q = waitlist ? `?waitlist=${encodeURIComponent(waitlist)}` : "";
  return `/api/admin/campaigns/${encodeURIComponent(key)}/preview${q}`;
}

export interface CampaignMessage {
  id: string;
  toEmail: string;
  position: number | null;
  list: string | null;
  subject: string;
  status: "pending" | "sent" | "failed" | "undeliverable";
  error: string | null;
  sentAt: string | null;
  firstOpenedAt: string | null;
  openCount: number;
  firstClickedAt: string | null;
  clickCount: number;
}

export interface SendBody {
  limit?: number;
  dryRun?: boolean;
  signupId?: string;
  email?: string;
}

export interface SendResult {
  campaign: string;
  // batch
  eligibleBefore?: number;
  processed?: number;
  sent?: number;
  failed?: number;
  skipped?: number;
  rateLimited?: boolean;
  fatal?: string;
  remaining?: number;
  missingLists?: string[];
  errors?: { position: number; error: string }[];
  // dryRun
  dryRun?: boolean;
  batchLimit?: number;
  sample?: { position: number; email: string; list: string }[];
  // single recipient
  outcome?: { status: string; reason?: string; error?: string; code?: string };
  target?: { position: number; email: string; list: string };
}

export function useCampaigns() {
  return useQuery({
    queryKey: queryKeys.campaigns,
    queryFn: () => adminGet<{ campaigns: CampaignSummary[] }>("campaigns"),
  });
}

export function useCampaign(key: string) {
  return useQuery({
    queryKey: queryKeys.campaign(key),
    queryFn: () => adminGet<CampaignDetail>(`campaigns/${encodeURIComponent(key)}`),
    enabled: !!key,
  });
}

export function useCampaignMessages(key: string, page = 1, limit = 50) {
  return useQuery({
    queryKey: [...queryKeys.campaignMessages(key), page, limit],
    queryFn: () =>
      adminGet<{ messages: CampaignMessage[]; pagination: Pagination }>(
        `campaigns/${encodeURIComponent(key)}/messages?page=${page}&limit=${limit}`
      ),
    enabled: !!key,
    placeholderData: keepPreviousData, // hold the current page while the next loads
  });
}

/** Send one batch (or a single recipient / dry-run). The page orchestrates the
 *  batch loop and invalidation; this just posts once. */
export function useSendCampaign() {
  return useMutation({
    mutationFn: ({ key, body }: { key: string; body: SendBody }) =>
      adminPost<SendResult>(`campaigns/${encodeURIComponent(key)}/send`, body),
  });
}

// ============ Export URL Helper ============

export function getExportUrl(waitlistId: string): string {
  return `/api/admin/waitlists/${waitlistId}/signups/export`;
}

export function getEmailPreviewUrl(
  waitlistId: string,
  template: string,
  params?: { email?: string; position?: number }
): string {
  const searchParams = new URLSearchParams();
  if (params?.email) searchParams.set("email", params.email);
  if (params?.position) searchParams.set("position", params.position.toString());
  const query = searchParams.toString();
  return `/api/admin/waitlists/${waitlistId}/emails/${template}/preview${query ? `?${query}` : ""}`;
}

// Re-export ApiError for use in components
export { ApiError };

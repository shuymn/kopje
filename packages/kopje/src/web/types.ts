import type { Account, EditVersion, FeaturedTag, Status } from "../mastodon/types";

// View-model types for Web SSR pages (src/web/**). Pure data structures decoupled from CoreStore SQLite internals.

export type SiteDocuments = { privacyPolicy: boolean; termsOfService: boolean };

export type Site = { domain: string; documents: SiteDocuments };

export type PageCursor = { maxId: string } | { minId: string } | null;

export type Paging = { newest: string | null; oldest: string | null; more: boolean };

export type ParentLink = { url: string; acct: string };

export type ProfileTab =
  | { kind: "posts" }
  | { kind: "with_replies" }
  | { kind: "media" }
  | { kind: "tagged"; tag: string };

export type FollowDirection = "followers" | "following";

export type StatusTabKind = "replies" | "reblogs" | "favourites" | "quotes";

export type TabList =
  | { kind: "replies"; statuses: Status[] }
  | { kind: "quotes"; statuses: Status[]; parents: Record<string, ParentLink> }
  | { kind: "reblogs" | "favourites"; accounts: Account[] };

export type Thread = { ancestors: Status[]; list: TabList; paging: Paging };

export type PageHistory = { versions: EditVersion[]; leftOut: number };

export type FeaturedTagLink = { featured: FeaturedTag; key: string };

export type InteractionTarget =
  | { kind: "account"; account: Account }
  | { kind: "status"; status: Status }
  | { kind: "not_found" };

export type Authorization = {
  clientId: string;
  name: string;
  website: string | null;
  scopes: string[];
  authorizedAt: string;
};

export type Authorizations = { apps: Authorization[]; otherSessions: number };

export type AccessDraft = {
  teamDomain: string;
  accountId: string;
  signInAud: string;
  adminAud: string;
  adminEmail: string;
  serviceTokenClientId: string | null;
};

export type InstanceConfig = {
  domain: string | null;
  teamDomain: string | null;
  adminEmail: string | null;
  adminUsername: string | null;
  serviceTokenClientId: string | null;
};

export type AccessStatus = {
  state: "none" | "running" | "unresolved" | "completed";
  completedAt: number | null;
  lateFailureAt: number | null;
};

export type Probe = { id: string; sentAt: number; consumedAt: number | null };

export type ImagesOutcome = "pass" | "quota" | "budget" | "invalid" | "failed";

export type ImagesCheck = { month: string; at: number; outcome: ImagesOutcome; code: number | null };

export type SetupView = {
  bootstrapped: boolean;
  authorized: boolean;
  draft: {
    domain: string | null;
    access: AccessDraft | null;
    accessRevision: number | null;
    accessReady: boolean;
  } | null;
  config: InstanceConfig | null;
  access: AccessStatus | null;
  probe: Probe | null;
  images: ImagesCheck | null;
  cronLastRun: number | null;
};

export function taggedPath(acct: string, tag: string): string {
  return `/@${acct}/tagged/${encodeURIComponent(tag)}`;
}

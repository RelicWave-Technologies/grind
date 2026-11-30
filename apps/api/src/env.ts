import 'dotenv/config';
import { z } from 'zod';

/**
 * Split a comma-separated list of origins, trimming whitespace and trailing
 * slashes. Entries that are not absolute URLs are dropped.
 */
export function parseUrlList(raw: string | undefined | null): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/u, ''))
    .filter((s) => {
      if (!s) return false;
      try {
        return Boolean(new URL(s).host);
      } catch {
        return false;
      }
    });
}

const UrlListSchema = z
  .string()
  .optional()
  .refine((v) => {
    if (!v || !v.trim()) return true;
    const parts = v.split(',').map((s) => s.trim()).filter(Boolean);
    return parts.length > 0 && parseUrlList(v).length === parts.length;
  }, 'must be one URL or a comma-separated list of URLs');

/** Split a comma-separated email allowlist: trimmed, lowercased, blanks dropped. */
export function parseEmailList(raw: string | undefined | null): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const EmailListSchema = z
  .string()
  .optional()
  .refine(
    (v) => parseEmailList(v).every((e) => z.string().email().safeParse(e).success),
    'must be one email or a comma-separated list of emails',
  );

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  // PORT is injected by most PaaS hosts (Heroku, Railway, ...). When set it
  // wins over API_PORT so the service binds where the platform expects.
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().url(),
  DIRECT_URL: z.string().url().optional(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 chars'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
  // 90-day sliding window: every use rotates the refresh token and resets this
  // clock, so an active session effectively never expires while access tokens
  // stay short-lived (15m) and revocable. Re-login only after 90d of inactivity.
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().int().min(3600).default(60 * 60 * 24 * 90),

  // --- Lark / Feishu (optional; integration is disabled when unset) ---
  // International tenant by default. Provide creds from the Lark Developer Console.
  LARK_APP_ID: z.string().min(1).optional(),
  LARK_APP_SECRET: z.string().min(1).optional(),
  // 32-byte key (base64 or base64url) used to encrypt OAuth refresh tokens at rest.
  LARK_TOKEN_KEY: z.string().min(1).optional(),
  // OAuth v2 hosts + redirects; sensible larksuite.com defaults.
  LARK_OAUTH_HOST: z.string().url().default('https://open.larksuite.com'),
  LARK_ACCOUNTS_HOST: z.string().url().default('https://accounts.larksuite.com'),
  LARK_LOGIN_REDIRECT_URI: z.string().url().optional(),
  LARK_CONNECT_REDIRECT_URI: z.string().url().optional(),
  // Legacy single-redirect config. Prefer the two flow-specific values above.
  LARK_OAUTH_REDIRECT_URI: z.string().url().optional(),
  // Dashboard origin(s): CORS allowlist + post-login redirects (first entry).
  // One URL or a comma-separated list; empty means unset. Read it through
  // dashboardOrigins(), never process.env directly.
  DASHBOARD_URL: UrlListSchema,

  // --- Lark login provisioning ---
  // Comma-separated emails created as ACTIVE ADMIN on first Lark login (they
  // bootstrap the workspace + grant everyone else's roles). Everyone else is
  // provisioned PENDING. Matching is case-insensitive + trimmed.
  LARK_BOOTSTRAP_ADMIN_EMAILS: z.string().optional(),
  /// approval_code of the workspace's Lark "Leave" approval. Present = leave is
  /// mirrored from Lark into the ledger. Read it through larkLeaveApprovalCode().
  LARK_LEAVE_APPROVAL_CODE: z.string().min(1).optional(),
  /// approval_code of the Lark "Work From Home Request" approval. Present =
  /// WFH requests are mirrored into Timo, which the attendance rules read.
  /// Read it through larkWfhApprovalCode().
  LARK_WFH_APPROVAL_CODE: z.string().min(1).optional(),
  /// approval_code of the Lark "Early Log-Out Request" approval. Present =
  /// approved early log-outs are mirrored into Timo, and the attendance rules
  /// judge those days on the lower early log-out minimums.
  /// Read it through larkEarlyLogoutApprovalCode().
  LARK_EARLY_LOGOUT_APPROVAL_CODE: z.string().min(1).optional(),
  // --- Developer tools ---
  // Comma-separated emails allowed to use the hidden developer tools (remote
  // agent resync at /dev/resync). Empty or unset = the feature is off and its
  // routes answer 404. Matching is case-insensitive + trimmed. Read it through
  // developerEmails(), never process.env directly.
  DEVELOPER_EMAILS: EmailListSchema,
  // Fixed id for the single workspace, used with upsert so concurrent first
  // logins never create duplicates.
  WORKSPACE_ID: z.string().min(1).default('ws_default'),
  // DEV ONLY: when 'true' AND NODE_ENV!=='production', the legacy email/password
  // /v1/auth/login endpoint stays mounted (for local dev + tests without a live
  // Lark tenant). Hard-off in production regardless of value.
  ALLOW_PASSWORD_LOGIN: z.enum(['true', 'false']).default('false'),

  // --- Timo tester-ops AI brain ---
  TIMO_AI_ENABLED: z.enum(['true', 'false']).default('false'),
  TIMO_AI_PROVIDER: z.enum(['openrouter', 'deepseek']).default('openrouter'),
  TIMO_AI_MODEL: z.string().min(1).optional(),
  OPENROUTER_API_KEY: z.string().min(1).optional(),
  DEEPSEEK_API_KEY: z.string().min(1).optional(),
  TIMO_AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  TIMO_AI_MAX_INPUT_CHARS: z.coerce.number().int().min(1000).max(50000).default(12000),
  /** Claude, for reading Lark ticket drafts (subject, category, related ticket). Off when unset. */
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  TICKET_AI_MODEL: z.string().min(1).default('claude-haiku-5-5'),
  TICKET_AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
  /**
   * The support agent: Claude answers Lark DMs like a support person, reading
   * the asker's own Timo data and offering a ticket when an admin must act.
   * On whenever ANTHROPIC_API_KEY is set, unless switched off here.
   */
  SUPPORT_AGENT_ENABLED: z.enum(['true', 'false']).default('true'),
  SUPPORT_AI_MODEL: z.string().min(1).default('claude-sonnet-5-5'),
  SUPPORT_AI_EFFORT: z.enum(['low', 'medium', 'high']).default('medium'),
  SUPPORT_AI_TIMEOUT_MS: z.coerce.number().int().min(5000).max(180000).default(90000),
  /** Agent replies one person can get in a day before it hands them to a ticket instead. */
  SUPPORT_AI_DAILY_TURNS: z.coerce.number().int().min(1).max(1000).default(60),
  TIMO_TESTER_BOT_ENABLED: z.enum(['true', 'false']).default('false'),
  TIMO_TESTER_GROUP_CHAT_ID: z.string().min(1).optional(),
  TIMO_TESTER_PING_TIMES: z.string().min(1).default('11:00,17:00'),
  TIMO_TESTER_HISTORY_POLL_INTERVAL_MS: z.coerce.number().int().min(3000).max(300000).default(5000),
  TIMO_PASSIVE_ISSUE_DETECTION_ENABLED: z.enum(['true', 'false']).default('false'),
  TIMO_CARD_MASCOT_IMAGE_KEY: z.string().min(1).optional(),
  TIMO_CARD_STREAMING_IMAGE_KEY: z.string().min(1).optional(),

  // Deploy schema/API first, then enable only after protocol-v2 checkpoints
  // are visible and the legacy cleanup dry run has been reviewed.
  TIMO_TIMER_LEASE_RECONCILER_ENABLED: z.enum(['true', 'false']).default('false'),
  // Server-controlled rollout for desktop server/local Today reconciliation.
  // Optional canary ids restrict SHADOW/VISIBLE to an explicit user cohort.
  TIMO_TODAY_LEDGER_MODE: z.enum(['OFF', 'SHADOW', 'VISIBLE']).default('OFF'),
  TIMO_TODAY_LEDGER_CANARY_USER_IDS: z.string().optional(),

  // --- Screenshots (optional; direct URLs on Screenshot rows also work) ---
  PUBLIC_APP_URL: z.string().url().optional(),

  // --- Cloudinary (legacy screenshot storage) ---
  // New shots go to Google Drive. These only let the screenshot routes keep
  // serving and completing rows uploaded to Cloudinary before that switch.
  CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
  CLOUDINARY_API_KEY: z.string().min(1).optional(),
  CLOUDINARY_API_SECRET: z.string().min(1).optional(),
  // Folder legacy screenshots were filed in. Defaults to "grind/screenshots".
  CLOUDINARY_FOLDER: z.string().min(1).default('grind/screenshots'),

  // --- Google Drive (screenshot storage) ---
  // /v1/screenshots/sign returns a Grind upload URL that the agent posts to
  // with its Cloudinary-shaped multipart body. The API stores the bytes in
  // Drive using this service account. Unset = screenshot upload is off.
  GOOGLE_DRIVE_CLIENT_EMAIL: z.string().email().optional(),
  GOOGLE_DRIVE_PRIVATE_KEY: z.string().min(1).optional(),
  GOOGLE_DRIVE_PRIVATE_KEY_BASE64: z.string().min(1).optional(),
  GOOGLE_DRIVE_FOLDER_ID: z.string().min(1).optional(),
  GOOGLE_DRIVE_SHARED_DRIVE_ID: z.string().min(1).optional(),
}).superRefine((value, ctx) => {
  // Without an allowlist CORS reflects any origin, with credentials: any site
  // could call the API as the signed-in dashboard user. Fine on a laptop, never
  // in production.
  if (value.NODE_ENV === 'production' && parseUrlList(value.DASHBOARD_URL).length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['DASHBOARD_URL'],
      message: 'DASHBOARD_URL is required in production (the CORS allowlist)',
    });
  }
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

/**
 * The configured dashboard origins, first one canonical. Parsed on each call so
 * a value set after this module loaded (a test, a process manager) is honoured
 * the same way at every read site.
 */
export function dashboardOrigins(): string[] {
  return parseUrlList(process.env.DASHBOARD_URL ?? env.DASHBOARD_URL);
}

/**
 * The developer allowlist, lowercased. Parsed on each call (like
 * dashboardOrigins) so a value set after this module loaded is honoured.
 */
export function developerEmails(): string[] {
  return parseEmailList(process.env.DEVELOPER_EMAILS ?? env.DEVELOPER_EMAILS);
}

/**
 * The Lark "Leave" approval_code, trimmed; undefined when unset or blank.
 * Parsed on each call (like dashboardOrigins) so a value set after this module
 * loaded is honoured.
 */
export function larkLeaveApprovalCode(): string | undefined {
  return (process.env.LARK_LEAVE_APPROVAL_CODE ?? env.LARK_LEAVE_APPROVAL_CODE)?.trim() || undefined;
}

/** The Lark "Work From Home Request" approval_code; see larkLeaveApprovalCode. */
export function larkWfhApprovalCode(): string | undefined {
  return (process.env.LARK_WFH_APPROVAL_CODE ?? env.LARK_WFH_APPROVAL_CODE)?.trim() || undefined;
}

/** The Lark "Early Log-Out Request" approval_code; see larkLeaveApprovalCode. */
export function larkEarlyLogoutApprovalCode(): string | undefined {
  return (process.env.LARK_EARLY_LOGOUT_APPROVAL_CODE ?? env.LARK_EARLY_LOGOUT_APPROVAL_CODE)?.trim() || undefined;
}

export function isDeveloperEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return developerEmails().includes(email.trim().toLowerCase());
}

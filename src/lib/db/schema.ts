import { blob, foreignKey, sqliteTable, text, integer, primaryKey, index, uniqueIndex, check, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { relations, sql } from "drizzle-orm";
import { randomWallpaper } from "../wallpapers";

// Users table
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  avatarUrl: text("avatar_url"),
  // A few words about themselves ("At lunch"), shown to everyone they share a
  // workspace with. Plain text, cleaned by src/lib/status-line.ts; null means
  // none. A line past its expiry is treated as none.
  statusText: text("status_text"),
  statusEmoji: text("status_emoji"),
  statusExpiresAt: integer("status_expires_at", { mode: "timestamp_ms" }),
  // A deactivated account cannot sign in or use anything; its data stays.
  // There is no pending state: whoever may sign up becomes active at once.
  status: text("status", { enum: ["active", "deactivated"] }).notNull().default("active"),
  deactivatedAt: integer("deactivated_at", { mode: "timestamp" }),
  // Why this account is an instance admin when it is stored here; null when
  // it is not, or when it is one only through INSTANCE_ADMINS (env).
  instanceAdminSource: text("instance_admin_source", { enum: ["bootstrap", "granted"] }),
  // Which rule let this account be created; null for accounts from before.
  signupSource: text("signup_source", { enum: ["open", "domain", "allowed", "invite", "env_admin", "bootstrap"] }),
  // The workspace whose invite created this account, for per-workspace caps.
  signupWorkspaceId: text("signup_workspace_id").references((): AnySQLiteColumn => workspaces.id, { onDelete: "set null" }),
  // Whether this account counted against SIGNUP_DAILY_LIMIT when it was
  // created, decided then: deleting its workspace or changing that workspace's
  // cap later must not change the day's count.
  signupCounted: integer("signup_counted", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  check("users_status", sql`${table.status} IN ('active', 'deactivated')`),
  check("users_instance_admin_source", sql`${table.instanceAdminSource} IS NULL OR ${table.instanceAdminSource} IN ('bootstrap', 'granted')`),
  check("users_signup_source", sql`${table.signupSource} IS NULL OR ${table.signupSource} IN ('open', 'domain', 'allowed', 'invite', 'env_admin', 'bootstrap')`),
  // The day's sign-up counts read recent accounts on every refused request.
  index("users_created_at").on(table.createdAt, table.id),
]);

// Sessions table
export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Magic links table
export const magicLinks = sqliteTable("magic_links", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  token: text("token").notNull().unique(),
  // Where to land after redeeming, e.g. "/join/<code>" for an invitee. Stored
  // with the link so the destination survives opening the mail in another
  // browser, where the login page's cookie is not available.
  redirect: text("redirect"),
  // The invite code the request came with (from /join/<code>), checked again
  // when the link is redeemed.
  inviteCode: text("invite_code"),
  // Six digits sent with the link, for signing in where the link cannot be
  // opened: an installed app on an iPhone keeps its own sign-in, apart from
  // the browser mail opens links in. Null for links from before codes.
  code: text("code"),
  // Wrong codes typed for this link; past the limit it is spent (redeem.ts).
  codeAttempts: integer("code_attempts").notNull().default(0),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  used: integer("used", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [index("magic_links_email_created").on(table.email, table.createdAt)]);

// Wrong sign-in codes, one row each, kept a day: the daily cap per inbox
// (src/lib/auth/redeem.ts). Counted whether or not the address was sent a
// link, so the cap answers the same for every address.
export const signInCodeFailures = sqliteTable("sign_in_code_failures", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  inbox: text("inbox").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (table) => [
  index("sign_in_code_failures_inbox_created").on(table.inbox, table.createdAt),
  // The day's cleanup deletes by time alone.
  index("sign_in_code_failures_created").on(table.createdAt),
]);

// Workspaces table
export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  // The URL key. Derived from the name at creation and stable across renames,
  // so saved links keep working; owners can change it in settings.
  slug: text("slug").notNull().unique(),
  inviteCode: text("invite_code").notNull().unique(),
  accessMode: text("access_mode", { enum: ["invite_only", "public"] })
    .notNull()
    .default("invite_only"),
  // Provenance survives ownership transfer; dismissal belongs to each owner.
  publicConversionVersion: integer("public_conversion_version"),
  // Only real creation enables this. The first non-owner membership clears it forever.
  firstTeamPending: integer("first_team_pending", { mode: "boolean" }).notNull().default(false),
  // The palette this workspace is drawn in, set by an owner in settings. Stored as a
  // plain id rather than an enum so adding or retiring a theme is a palette entry and
  // `make themes`, not a migration; src/lib/themes.ts falls back when an id no longer
  // exists, which is what keeps a workspace on a retired theme working. See docs/THEMES.md.
  theme: text("theme").notNull().default("tokyo-night"),
  /**
   * What someone who joins by the invite link becomes. A team invites
   * colleagues, so `tenant` (a room of their own) is the default; a class
   * invites students, so its owner sets `visitor` and hands out rooms by name.
   *
   * It applies to new members only: an existing member who opens the link
   * again keeps the tenancy they have.
   */
  defaultTenancy: text("default_tenancy", { enum: ["tenant", "visitor"] })
    .notNull()
    .default("tenant"),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  // Who created it. Unlike the owner it never changes, so a trial or a cap
  // follows the creator even after ownership is handed over.
  createdBy: text("created_by").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
  // Where invitees land: the shared Common Room it was created with.
  defaultOfficeId: text("default_office_id").references((): AnySQLiteColumn => offices.id, { onDelete: "set null" }),
  // State set by whoever operates the install, through the Admin API. Null
  // means no limit, no notice, open.
  memberLimit: integer("member_limit"),
  noticeText: text("notice_text"),
  noticeLinkUrl: text("notice_link_url"),
  noticeLinkLabel: text("notice_link_label"),
  // Rooms closed: pages, history and uploads stay readable; no calls, no chat writes.
  roomsClosedAt: integer("rooms_closed_at", { mode: "timestamp" }),
  suspendedAt: integer("suspended_at", { mode: "timestamp" }),
  suspendedReason: text("suspended_reason"),
  maxParticipants: integer("max_participants"),
  uploadQuotaMb: integer("upload_quota_mb"),
  inviteSignupsPerDay: integer("invite_signups_per_day"),
  // The highest entitlement generation applied; lower ones are ignored.
  entitlementGeneration: integer("entitlement_generation").notNull().default(0),
  lastActiveAt: integer("last_active_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  // NOTE: a migration in drizzle/ (0025) adds an AFTER DELETE trigger on this
  // table that writes deleted_workspaces. drizzle-kit cannot declare triggers,
  // and a generated rebuild of this table drops them: if a migration ever
  // rebuilds `workspaces`, recreate the trigger in a custom migration after
  // it. tests/saas-schema.test.mjs fails when it is missing.
  check("workspaces_limits", sql`(${table.memberLimit} IS NULL OR ${table.memberLimit} >= 1)
    AND (${table.maxParticipants} IS NULL OR ${table.maxParticipants} >= 1)
    AND (${table.uploadQuotaMb} IS NULL OR ${table.uploadQuotaMb} >= 1)
    AND (${table.inviteSignupsPerDay} IS NULL OR ${table.inviteSignupsPerDay} >= 1)`),
  check("workspaces_notice_length", sql`${table.noticeText} IS NULL OR length(${table.noticeText}) <= 140`),
  index("workspaces_created_id").on(table.createdAt, table.id),
  index("workspaces_owner_id").on(table.ownerId, table.id),
]);

// Deleted workspaces, written by a trigger (see the note on `workspaces`), so
// a cascade from deleting the owner's account is recorded too.
export const deletedWorkspaces = sqliteTable("deleted_workspaces", {
  id: text("id").primaryKey(),
  deletedAt: integer("deleted_at", { mode: "timestamp" }).notNull(),
}, (table) => [index("deleted_workspaces_deleted_id").on(table.deletedAt, table.id)]);

/** Trusted call targets survive cascades and restarts until every retained JWT expires. No cascading foreign keys. */
export const pendingDeletedWorkspaceRooms = sqliteTable("pending_deleted_workspace_rooms", {
  officeId: text("office_id").primaryKey(),
  workspaceId: text("workspace_id").notNull(),
  deletedOwnerId: text("deleted_owner_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  retainUntil: integer("retain_until", { mode: "timestamp" }).notNull(),
}, (table) => [index("pending_deleted_rooms_workspace").on(table.workspaceId)]);

// One row per workspace and UTC day (YYYY-MM-DD) on which two or more members
// were in one room.
export const workspaceCallDays = sqliteTable("workspace_call_days", {
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
}, (table) => [primaryKey({ columns: [table.workspaceId, table.day] })]);

// The install's sign-up policy: always exactly one row (id 1).
export const instanceSettings = sqliteTable("instance_settings", {
  id: integer("id").primaryKey(),
  installId: text("install_id").notNull(),
  signupPolicy: text("signup_policy", { enum: ["invite_only", "domains", "open"] }).notNull().default("invite_only"),
  // JSON lists of lowercased punycode domains or addresses, read and written whole.
  allowedDomains: text("allowed_domains").notNull().default("[]"),
  allowedEmails: text("allowed_emails").notNull().default("[]"),
  blockedDomains: text("blocked_domains").notNull().default("[]"),
  workspaceCreation: text("workspace_creation", { enum: ["everyone", "admins"] }).notNull().default("admins"),
  signupContact: text("signup_contact"),
  waitlistUrl: text("waitlist_url"),
  // Set when the row had gone missing and was recreated at start; an admin's
  // save clears it.
  recreatedAt: integer("recreated_at", { mode: "timestamp" }),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  check("instance_settings_single_row", sql`${table.id} = 1`),
  check("instance_settings_signup_policy", sql`${table.signupPolicy} IN ('invite_only', 'domains', 'open')`),
  check("instance_settings_workspace_creation", sql`${table.workspaceCreation} IN ('everyone', 'admins')`),
]);

// One-time callouts a person has dismissed, one row each so two dismissals at
// once both stick.
export const userNotices = sqliteTable("user_notices", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  notice: text("notice").notNull(),
  workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  seenAt: integer("seen_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (table) => [primaryKey({ columns: [table.userId, table.notice] })]);

/** Whole request identities survive a lost response and process restart. */
export const inviteReceipts = sqliteTable("invite_receipts", {
  senderId: text("sender_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  operationId: text("operation_id").notNull(),
  payloadHash: text("payload_hash").notNull(),
  resultJson: text("result_json").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
}, (table) => [primaryKey({ columns: [table.senderId, table.workspaceId, table.operationId] }), index("invite_receipts_expiry").on(table.expiresAt)]);

export const digestNotifications = sqliteTable("digest_notifications", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  // Sealed before the first SMTP attempt; retries may filter, never append.
  sealedAt: integer("sealed_at", { mode: "timestamp" }),
  settledAt: integer("settled_at", { mode: "timestamp" }),
  nextEligibleAt: integer("next_eligible_at", { mode: "timestamp" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
}, (table) => [index("digest_notifications_due").on(table.settledAt, table.nextEligibleAt), index("digest_notifications_owner").on(table.ownerId), index("digest_notifications_expiry").on(table.expiresAt, table.id)]);

export const refusalEvents = sqliteTable("refusal_events", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  requesterId: text("requester_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  // Never retain an invitation bearer token in a notification event.
  inviteFingerprint: text("invite_fingerprint").notNull().default(""),
  utcDay: text("utc_day").notNull(),
  attemptedAt: integer("attempted_at", { mode: "timestamp" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  notificationId: text("notification_id").references(() => digestNotifications.id, { onDelete: "cascade" }),
  nextEligibleAt: integer("next_eligible_at", { mode: "timestamp" }).notNull().default(sql`0`),
}, (table) => [
  uniqueIndex("refusal_events_once").on(table.workspaceId, table.requesterId, table.utcDay),
  index("refusal_events_ready").on(table.notificationId, table.nextEligibleAt, table.utcDay),
  index("refusal_events_expiry").on(table.expiresAt),
]);

/** Claim identity outlives job payload cleanup; deleting a job cannot free a day's allowance. */
export const digestAllowances = sqliteTable("digest_allowances", {
  ownerId: text("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  utcDay: text("utc_day").notNull(),
  notificationId: text("notification_id").notNull(),
}, (table) => [primaryKey({ columns: [table.ownerId, table.utcDay] }), index("digest_allowances_day").on(table.utcDay)]);

export const digestMeta = sqliteTable("digest_meta", {
  id: integer("id").primaryKey(),
  admittedUtcDay: text("admitted_utc_day").notNull().default("1970-01-01"),
}, (table) => [check("digest_meta_single_row", sql`${table.id} = 1`)]);

/** Owner-level backoff keeps an oversized aggregate whole without updating its unbounded events. */
export const digestOwnerSchedule = sqliteTable("digest_owner_schedule", {
  ownerId: text("owner_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  nextEligibleAt: integer("next_eligible_at", { mode: "timestamp" }).notNull(),
}, (table) => [index("digest_owner_schedule_due").on(table.nextEligibleAt)]);

// Mail waiting to be sent, so a restart loses nothing and a slow mail server
// does not slow down requests (src/lib/mail/outbox.ts). Once a row is sent or
// given up its bodies are blanked, so a sign-in link never sits here or in a
// backup after it has done its job.
export const mailOutbox = sqliteTable("mail_outbox", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["signin", "refusal", "invite", "notification"] }).notNull(),
  deliveryPolicy: text("delivery_policy", { enum: ["standard", "owner_refusals"] }).notNull().default("standard"),
  digestId: text("digest_id").references(() => digestNotifications.id, { onDelete: "cascade" }),
  toAddress: text("to_address").notNull(),
  replyTo: text("reply_to"),
  subject: text("subject").notNull(),
  textBody: text("text_body").notNull(),
  htmlBody: text("html_body"),
  attempts: integer("attempts").notNull().default(0),
  lastAttemptAt: integer("last_attempt_at", { mode: "timestamp" }),
  sentAt: integer("sent_at", { mode: "timestamp" }),
  // Set when the outbox stopped trying: too old to be useful, or the recipient's address refused for good.
  givenUpAt: integer("given_up_at", { mode: "timestamp" }),
  lastError: text("last_error"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("mail_outbox_unsent").on(table.sentAt, table.createdAt),
  // The refusal-mail hourly cap counts recent rows of one kind.
  index("mail_outbox_kind_created").on(table.kind, table.createdAt),
  index("mail_outbox_policy").on(table.deliveryPolicy, table.sentAt, table.givenUpAt, table.id),
  uniqueIndex("mail_outbox_digest").on(table.digestId),
  check("mail_outbox_delivery_policy", sql`(${table.deliveryPolicy} = 'standard' AND ${table.digestId} IS NULL) OR (${table.deliveryPolicy} = 'owner_refusals' AND ${table.kind} = 'notification' AND ${table.digestId} IS NOT NULL)`),
  check("mail_outbox_kind", sql`${table.kind} IN ('signin', 'refusal', 'invite', 'notification')`),
]);

// Workspace members table (junction table)
export const workspaceMembers = sqliteTable(
  "workspace_members",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "admin", "user"] })
      .notNull()
      .default("user"),
    /**
     * Whether this person gets a room of their own. Tenants are the house's
     * residents and have a personal office; visitors never do. Otherwise a
     * visitor is a member like any other: shared rooms and open doors let
     * them in, and an ask-first door after an accepted knock. A teacher is a
     * tenant and her students are visitors.
     *
     * This is a different axis from `role`: role is authority over the
     * workspace, tenancy is whether you get a room. The two are not fully
     * independent, so a CHECK keeps owners and admins from being visitors.
     */
    tenancy: text("tenancy", { enum: ["tenant", "visitor"] })
      .notNull()
      .default("tenant"),
    /**
     * This member's own palette in this workspace, or null to follow the
     * workspace's `theme` (the default an owner or admin sets for everyone).
     * Plain text like `workspaces.theme`, so retiring a theme is never a
     * migration; resolution falls back to the workspace theme, then the app
     * default. See docs/THEMES.md.
     */
    theme: text("theme"),
    joinedAt: integer("joined_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    // Someone who runs the workspace must have a desk in it.
    check(
      "workspace_members_privileged_are_tenants",
      sql`${table.role} = 'user' OR ${table.tenancy} = 'tenant'`
    ),
  ]
);

/**
 * One row per user who has ever been seen online. `status` is what the person
 * chose; whether they read as online, away or offline also depends on
 * `lastSeenAt`, which the client refreshes while the tab is open. See
 * `src/lib/presence.ts`.
 */
export const userPresence = sqliteTable("user_presence", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["online", "idle", "dnd", "invisible"] })
    .notNull()
    .default("online"),
  // Nobody at the keyboard for the idle window, even when a call keeps the
  // status above at Online. Push reads it (src/lib/push/policy.ts).
  autoAway: integer("auto_away", { mode: "boolean" }).notNull().default(false),
  // When a chosen Away, Do not disturb or Invisible ends (null: it does not).
  // The tab reverts on its own; push reads this so a lapsed Do not disturb
  // stops silencing DMs even after the tab has closed.
  statusUntil: integer("status_until", { mode: "timestamp_ms" }),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Offices table
export const offices = sqliteTable(
  "offices",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /**
     * The tenant whose personal office this is, or null for a shared room
     * (Common Room, Theater). One office per tenant per workspace, enforced
     * by `offices_one_per_owner`.
     *
     * The cascade covers deleting the user. It does NOT cover removing them
     * from a workspace, which deletes only the membership row, so
     * removeWorkspaceMember deletes their office in that workspace itself and
     * closes its LiveKit room. Either way an office never outlives its tenant.
     */
    ownerId: text("owner_id").references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    /**
     * The sign on a person's door, read after their name: "Daniel's Den",
     * "Ms. Rivera's Classroom". Null means Office: that is every room made
     * before signs existed, and every new personal office until somebody picks
     * one, since `ensureTenantOffice` does not set it. A shared room carries a
     * hand-written `name` instead and leaves this unset too. See
     * `src/lib/place-words.ts`.
     */
    placeWord: text("place_word"),
    occupancyVisibility: text("occupancy_visibility", { enum: ["people", "count", "presence"] })
      .notNull().default("people"),
    occupancyVisibilityRevision: integer("occupancy_visibility_revision").notNull().default(0),
    nameRevision: integer("name_revision").notNull().default(0),
    descriptionRevision: integer("description_revision").notNull().default(0),
    placeWordRevision: integer("place_word_revision").notNull().default(0),
    extensionsRevision: integer("extensions_revision").notNull().default(0),
    /**
     * What a visitor sees before trying the door. `open` lets anyone walk in,
     * `ask` requires an accepted knock, `closed` turns knocks away. Shared
     * rooms are always `open`.
     */
    doorState: text("door_state", { enum: ["open", "ask", "closed"] })
      .notNull()
      .default("open"),
    /**
     * What hangs on the wall behind the call: a value `src/lib/wallpapers.ts`
     * reads, or null for a plain wall. Every new room, however it is made,
     * draws one of the stock photos. Migration 0043 gave older rooms theirs.
     */
    wallpaper: text("wallpaper").$defaultFn(() => randomWallpaper()),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    check("office_occupancy_visibility", sql`${table.occupancyVisibility} IN ('people', 'count', 'presence') AND ${table.occupancyVisibilityRevision} >= 0`),
    check("office_field_revisions", sql`${table.nameRevision} >= 0 AND ${table.descriptionRevision} >= 0 AND ${table.placeWordRevision} >= 0 AND ${table.extensionsRevision} >= 0`),
    uniqueIndex("offices_one_per_owner").on(table.workspaceId, table.ownerId),
    // Your offices across workspaces: the knock inbox polls by owner alone, and
    // deleting a user cascades through owner_id.
    index("offices_owner").on(table.ownerId),
  ]
);

export const officeExtensions = sqliteTable("office_extensions", {
  officeId: text("office_id").notNull().references(() => offices.id, { onDelete: "cascade" }),
  extensionId: text("extension_id").notNull(),
  displayName: text("display_name").notNull(),
  configVersion: integer("config_version").notNull(),
  config: text("config").notNull().default("{}"),
  sortOrder: integer("sort_order").notNull(),
  revision: integer("revision").notNull().default(0),
  instanceRevision: integer("instance_revision").notNull(),
}, t => [primaryKey({ columns: [t.officeId, t.extensionId] }), check("extension_revisions", sql`${t.revision} >= 0 AND ${t.instanceRevision} >= 0 AND ${t.configVersion} >= 1`)]);

export const officeStopwatches = sqliteTable("office_stopwatches", {
  officeId: text("office_id").primaryKey(),
  extensionId: text("extension_id").notNull().default("stopwatch"),
  accumulatedMs: integer("accumulated_ms").notNull().default(0),
  startedAtMs: integer("started_at_ms"),
  revision: integer("revision").notNull().default(0),
}, t => [
  foreignKey({ columns: [t.officeId, t.extensionId], foreignColumns: [officeExtensions.officeId, officeExtensions.extensionId] }).onDelete("cascade"),
  check("stopwatch_only", sql`${t.extensionId} = 'stopwatch'`),
  check("stopwatch_nonnegative", sql`${t.accumulatedMs} >= 0 AND ${t.revision} >= 0 AND (${t.startedAtMs} IS NULL OR ${t.startedAtMs} >= 0)`),
]);

export const meetingRecordings = sqliteTable("meeting_recordings", {
  id: text("id").primaryKey(),
  officeId: text("office_id").notNull().references(() => offices.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  roomSid: text("room_sid").notNull(),
  starterId: text("starter_id").references(() => users.id, { onDelete: "set null" }),
  state: text("state", { enum: ["queued", "recording", "stopping", "processing", "ready", "failed", "no_audio"] }).notNull(),
  lease: text("lease"),
  deadline: integer("deadline"),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  // Committed with the audio. Playback can start while the transcript is still processing.
  durationMs: integer("duration_ms"),
  transcript: text("transcript"),
  recap: text("recap"),
}, (t) => [
  // All nonterminal states consume the same slot, even between capture and decoding.
  uniqueIndex("meeting_recordings_active").on(sql`(1)`).where(sql`${t.state} in ('queued', 'recording', 'stopping', 'processing')`),
  index("meeting_recordings_office").on(t.officeId, t.createdAt),
  index("meeting_recordings_workspace").on(t.workspaceId, t.createdAt),
  index("meeting_recordings_expiry").on(t.expiresAt),
]);

export const meetingRecordingParticipants = sqliteTable("meeting_recording_participants", {
  recordingId: text("recording_id").notNull().references(() => meetingRecordings.id, { onDelete: "cascade" }),
  participantSid: text("participant_sid").notNull(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
}, (t) => [
  primaryKey({ columns: [t.recordingId, t.participantSid] }),
  index("meeting_recording_participants_user").on(t.userId, t.recordingId),
]);

// Media and its access record commit together. List and status queries never
// select the blob, and expiry or deletion removes it with the recording.
export const meetingRecordingAudio = sqliteTable("meeting_recording_audio", {
  recordingId: text("recording_id").primaryKey().references(() => meetingRecordings.id, { onDelete: "cascade" }),
  audio: blob("audio", { mode: "buffer" }).notNull(),
});

/**
 * A knock on a personal office whose door is set to ask first. The tenant
 * accepts or declines; ignoring it costs nothing, because an unanswered knock
 * simply lapses after KNOCK_TTL_MS (src/lib/doors.ts). Expiry is computed from
 * `createdAt` rather than stored, so nothing has to sweep stale rows.
 *
 * An accepted knock is an admission: it lets the knocker in for
 * ADMISSION_WINDOW_MS after `respondedAt`, which is when the tenant answered
 * or, once they are in, when they were last seen in the call (renewAdmission). Closing the door declines a live admission. Rows are kept
 * as history and for rate limiting, and go with the office or either person.
 */
export const knocks = sqliteTable(
  "knocks",
  {
    id: text("id").primaryKey(),
    officeId: text("office_id")
      .notNull()
      .references(() => offices.id, { onDelete: "cascade" }),
    knockerId: text("knocker_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["pending", "accepted", "declined", "withdrawn"] })
      .notNull()
      .default("pending"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    respondedAt: integer("responded_at", { mode: "timestamp" }),
  },
  (table) => [
    // The tenant's inbox and the knocker's live knock both read by office.
    index("knocks_office_status").on(table.officeId, table.status),
    // Rate limiting counts one person's recent knocks on one office.
    index("knocks_knocker_office_created").on(table.knockerId, table.officeId, table.createdAt),
  ]
);

// Conversations table (DM threads between users). A thread belongs to the
// workspace it was started in: the same pair has one thread per workspace
// they share. Null only on threads from before scoping that the migration
// could not place in a workspace both people belong to.
export const conversations = sqliteTable("conversations", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .references(() => workspaces.id, { onDelete: "cascade" }),
  participant1Id: text("participant1_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  participant2Id: text("participant2_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  lastMessageAt: integer("last_message_at", { mode: "timestamp" }),
  lastMessageSequence: integer("last_message_sequence"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  // Canonical order plus uniqueness also rejects reversed pairs outside the action.
  check("conversations_canonical_order", sql`participant1_id <= participant2_id`),
  uniqueIndex("conversations_pair_unique").on(table.workspaceId, table.participant1Id, table.participant2Id),
  index("conversations_participant1_recent").on(table.participant1Id, table.lastMessageSequence, table.id, table.workspaceId),
  index("conversations_participant2_recent").on(table.participant2Id, table.lastMessageSequence, table.id, table.workspaceId),
]);

// Legacy duplicate conversation URLs continue to resolve to their survivor.
export const conversationAliases = sqliteTable("conversation_aliases", {
  oldId: text("old_id").primaryKey(),
  conversationId: text("conversation_id").notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
}, (table) => [index("conversation_aliases_target").on(table.conversationId)]);

// Messages table
export const messages = sqliteTable("messages", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  deliverySequence: integer("delivery_sequence").notNull().default(0),
  id: text("id").notNull().unique(),
  conversationId: text("conversation_id")
    .notNull()
    .references(() => conversations.id, { onDelete: "cascade" }),
  senderId: text("sender_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  readAt: integer("read_at", { mode: "timestamp" }),
  /** When the sender last changed the text. Null for a message as first sent. */
  editedAt: integer("edited_at", { mode: "timestamp" }),
  /**
   * When this message was withdrawn. The row stays, because message IDs are
   * the chat cursors: removing one would break the catch-up poll of every
   * client that had already seen it. A deleted message is left out of pages,
   * of unread counts, and of its images' audience.
   */
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  /** Who withdrew it. Only ever the sender for a private message. */
  deletedBy: text("deleted_by").references(() => users.id, { onDelete: "set null" }),
  /**
   * Bumped on every edit and delete, counted within the conversation. A thread
   * polls forward by cursor, which can never report a change to a message it
   * already holds, so it also asks for everything above the revision it last
   * saw. Zero means "as sent".
   */
  revision: integer("revision").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  index("messages_conversation_delivery").on(table.conversationId, table.sequence),
  uniqueIndex("messages_local_delivery").on(table.conversationId, table.deliverySequence),
  index("messages_incoming_unread").on(table.conversationId, table.senderId)
    .where(sql`read_at IS NULL`),
  // The revision feed asks one conversation for everything above a watermark.
  index("messages_conversation_revision").on(table.conversationId, table.revision)
    .where(sql`revision > 0`),
]);

export const officeMessages = sqliteTable("office_messages", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  deliverySequence: integer("delivery_sequence").notNull().default(0),
  id: text("id").notNull().unique(),
  officeId: text("office_id").notNull()
    .references(() => offices.id, { onDelete: "cascade" }),
  senderId: text("sender_id").notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  /** When the sender last changed the text. Null for a message as first sent. */
  editedAt: integer("edited_at", { mode: "timestamp" }),
  /** When this message was withdrawn. See `messages.deletedAt` for why it stays. */
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  /** The sender, or whoever runs the workspace and moderated the room. */
  deletedBy: text("deleted_by").references(() => users.id, { onDelete: "set null" }),
  /** Bumped on every edit and delete, counted within the office. See `messages.revision`. */
  revision: integer("revision").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("office_messages_office_delivery").on(table.officeId, table.sequence),
  uniqueIndex("office_messages_local_delivery").on(table.officeId, table.deliverySequence),
  index("office_messages_office_revision").on(table.officeId, table.revision)
    .where(sql`revision > 0`),
]);

// Reads belong to a member and an actually displayed message, never a whole feed.
export const officeMessageReads = sqliteTable("office_message_reads", {
  userId: text("user_id").notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  messageId: text("message_id").notNull()
    .references(() => officeMessages.id, { onDelete: "cascade" }),
  readAt: integer("read_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.messageId] }),
  index("office_message_reads_message").on(table.messageId),
]);

// One sender's retry key names exactly one message across BOTH kinds of chat.
// Message + key + conversation metadata commit in the same immediate transaction.
export const messageSendKeys = sqliteTable("message_send_keys", {
  senderId: text("sender_id").notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  clientSendId: text("client_send_id").notNull(),
  dmMessageId: text("dm_message_id")
    .references(() => messages.id, { onDelete: "cascade" }),
  officeMessageId: text("office_message_id")
    .references(() => officeMessages.id, { onDelete: "cascade" }),
}, (table) => [
  primaryKey({ columns: [table.senderId, table.clientSendId] }),
  check("message_send_keys_one_message", sql`(dm_message_id IS NOT NULL) <> (office_message_id IS NOT NULL)`),
  index("message_send_keys_dm").on(table.dmMessageId),
  index("message_send_keys_office").on(table.officeMessageId),
]);

// Images pasted or dropped into chat. A row is created when the upload lands
// and stays unattached until its message commits, which links it in the same
// transaction; deleting the message deletes the row. The bytes live on disk
// beside the database (see src/lib/chat-images.ts), never in SQLite.
export const chatImages = sqliteTable("chat_images", {
  id: text("id").primaryKey(),
  uploaderId: text("uploader_id").notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  mime: text("mime", { enum: ["image/png", "image/jpeg", "image/gif", "image/webp"] }).notNull(),
  size: integer("size").notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  dmMessageId: text("dm_message_id")
    .references(() => messages.id, { onDelete: "cascade" }),
  officeMessageId: text("office_message_id")
    .references(() => officeMessages.id, { onDelete: "cascade" }),
  // The workspace whose storage quota this image counts against, set when it
  // is attached; null while unsent and for direct messages from before
  // workspaces scoped them.
  workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  // Order within the message, as the sender arranged them.
  position: integer("position").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  check("chat_images_one_message", sql`dm_message_id IS NULL OR office_message_id IS NULL`),
  index("chat_images_dm").on(table.dmMessageId),
  index("chat_images_office").on(table.officeMessageId),
  index("chat_images_uploader").on(table.uploaderId, table.createdAt),
  index("chat_images_workspace").on(table.workspaceId),
]);

// One row per browser that agreed to message notifications. It belongs to the
// sign-in that created it, so signing out (which deletes the session) stops
// pushes to that browser, and an expired session stops them without a sweep.
export const pushSubscriptions = sqliteTable("push_subscriptions", {
  endpoint: text("endpoint").primaryKey(),
  userId: text("user_id").notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull()
    .references(() => sessions.id, { onDelete: "cascade" }),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (table) => [
  index("push_subscriptions_user").on(table.userId),
  index("push_subscriptions_session").on(table.sessionId),
]);

// Relations
export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions),
  ownedWorkspaces: many(workspaces),
  workspaceMemberships: many(workspaceMembers),
  sentMessages: many(messages),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, {
    fields: [sessions.userId],
    references: [users.id],
  }),
}));

export const workspacesRelations = relations(workspaces, ({ one, many }) => ({
  owner: one(users, {
    fields: [workspaces.ownerId],
    references: [users.id],
  }),
  members: many(workspaceMembers),
  offices: many(offices),
}));

export const workspaceMembersRelations = relations(
  workspaceMembers,
  ({ one }) => ({
    workspace: one(workspaces, {
      fields: [workspaceMembers.workspaceId],
      references: [workspaces.id],
    }),
    user: one(users, {
      fields: [workspaceMembers.userId],
      references: [users.id],
    }),
  })
);

export const officesRelations = relations(offices, ({ one }) => ({
  workspace: one(workspaces, {
    fields: [offices.workspaceId],
    references: [workspaces.id],
  }),
  owner: one(users, {
    fields: [offices.ownerId],
    references: [users.id],
  }),
}));

export const conversationsRelations = relations(conversations, ({ one, many }) => ({
  participant1: one(users, {
    fields: [conversations.participant1Id],
    references: [users.id],
    relationName: "participant1",
  }),
  participant2: one(users, {
    fields: [conversations.participant2Id],
    references: [users.id],
    relationName: "participant2",
  }),
  messages: many(messages),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
  sender: one(users, {
    fields: [messages.senderId],
    references: [users.id],
  }),
}));

// Types
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type MagicLink = typeof magicLinks.$inferSelect;
export type NewMagicLink = typeof magicLinks.$inferInsert;
export type Workspace = typeof workspaces.$inferSelect;
export type NewWorkspace = typeof workspaces.$inferInsert;
export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type NewWorkspaceMember = typeof workspaceMembers.$inferInsert;
export type Office = typeof offices.$inferSelect;
export type NewOffice = typeof offices.$inferInsert;
export type Conversation = typeof conversations.$inferSelect;
export type NewConversation = typeof conversations.$inferInsert;
export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type OfficeMessage = typeof officeMessages.$inferSelect;
export type NewOfficeMessage = typeof officeMessages.$inferInsert;
export type UserPresence = typeof userPresence.$inferSelect;
export type NewUserPresence = typeof userPresence.$inferInsert;
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type ChatImageRow = typeof chatImages.$inferSelect;

// Generic operator evidence. No cascading references: these facts survive resource deletion.
export const workspaceHistoryState = sqliteTable("workspace_history_state", {
  id: integer("id").primaryKey(),
  epoch: text("epoch").notNull(),
  startedAt: integer("started_at_ms").notNull(),
  confirmedAt: integer("confirmed_at_ms"),
  activeBatchId: text("active_batch_id"),
  activeBatchStartedAt: integer("active_batch_started_ms"),
  clockHighWaterMs: integer("clock_high_water_ms").notNull().default(0),
}, table => [check("workspace_history_singleton", sql`${table.id} = 1`)]);
export const workspaceHistoryCreators = sqliteTable("workspace_history_creators", {
  creatorId: text("creator_id").primaryKey(),
  complete: integer("complete", { mode: "boolean" }).notNull(),
  firstWorkspaceId: text("first_workspace_id"),
});
export const workspaceHistoryBatches = sqliteTable("workspace_history_batches", {
  id: text("id").primaryKey(),
  startedAt: integer("started_at_ms").notNull(),
  beforeCommitAt: integer("before_commit_at_ms"),
  observedCommitAt: integer("observed_commit_at_ms"),
  clockValid: integer("clock_valid", { mode: "boolean" }).notNull().default(true),
}, table => [index("workspace_history_commit_observed").on(table.observedCommitAt)]);
export const workspaceHistoryEvents = sqliteTable("workspace_history_events", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  eventId: text("event_id").notNull().unique(),
  workspaceId: text("workspace_id").notNull(),
  createdBy: text("created_by"),
  createdAt: integer("created_at", { mode: "timestamp" }),
  kind: text("kind", { enum: ["baseline", "deleted_baseline", "created", "members", "account", "deleted"] }).notNull(),
  activeMemberCount: integer("active_member_count").notNull(),
  recordedAt: integer("recorded_at_ms").notNull(),
  batchId: text("batch_id"),
}, table => [
  index("workspace_history_workspace_sequence").on(table.workspaceId, table.sequence),
  index("workspace_history_batch_sequence").on(table.batchId, table.sequence),
  check("workspace_history_count", sql`${table.activeMemberCount} >= 0`),
]);

import {
  sqliteTable,
  text,
  integer,
  real,
  primaryKey,
  index,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  discordId: text("discord_id").notNull().unique(),
  discordUsername: text("discord_username").notNull(),
  discordAvatar: text("discord_avatar"),
  steamId: text("steam_id"),
  pendingRustLink: integer("pending_rust_link", { mode: "boolean" }).notNull().default(false),
  /** Pending FCM pairing: steam | companion | master */
  pendingLinkType: text("pending_link_type"),
  companionPlayerId: text("companion_player_id"),
  companionTokenEncrypted: text("companion_token_encrypted"),
  companionLinkedAt: integer("companion_linked_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  refreshTokenHash: text("refresh_token_hash").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const fcmCredentials = sqliteTable("fcm_credentials", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  configEncrypted: text("config_encrypted").notNull(),
  registeredAt: integer("registered_at", { mode: "timestamp" }).notNull(),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const rustServers = sqliteTable("rust_servers", {
  id: text("id").primaryKey(),
  fcmCredentialId: text("fcm_credential_id").references(() => fcmCredentials.id, {
    onDelete: "cascade",
  }),
  name: text("name").notNull(),
  /**
   * Legacy direct-connect endpoint. Relay rows (companionServerId set) keep the
   * '' / 0 sentinel only because these columns are NOT NULL; never dial them.
   * ponytail: sentinel ceiling — upgrade by making ip/port nullable in a table
   * rebuild migration once relay-only rows are common.
   */
  ip: text("ip").notNull(),
  port: integer("port").notNull(),
  /**
   * Companion relay server GUID. When set, Rust+ connects through the relay and
   * ip/port are ignored. Legacy ip:port rows keep this null.
   */
  companionServerId: text("companion_server_id"),
  playerId: text("player_id").notNull(),
  playerTokenEncrypted: text("player_token_encrypted").notNull(),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(false),
  notificationSettingsJson: text("notification_settings_json"),
  worldEventStateJson: text("world_event_state_json"),
  mapFilePath: text("map_file_path"),
  mapUploadedAt: integer("map_uploaded_at", { mode: "timestamp" }),
  mapSeed: integer("map_seed"),
  mapWorldSize: integer("map_world_size"),
  mapParseStatus: text("map_parse_status"),
  mapParseError: text("map_parse_error"),
  mapParsedAt: integer("map_parsed_at", { mode: "timestamp" }),
  /** Last seen map seed / wipe countdown — used to detect server wipes. */
  trackedMapSeed: integer("tracked_map_seed"),
  trackedWipeAt: integer("tracked_wipe_at"),
  /** Last map size (meters) from Rust+ getInfo — used when getInfo is slow or unavailable. */
  rustMapSize: integer("rust_map_size"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const mapDrawings = sqliteTable("map_drawings", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  tool: text("tool").notNull(),
  color: text("color").notNull(),
  width: integer("width").notNull(),
  pointsJson: text("points_json").notNull(),
  label: text("label").notNull().default(""),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const mapPins = sqliteTable("map_pins", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  x: integer("x", { mode: "number" }).notNull(),
  y: integer("y", { mode: "number" }).notNull(),
  notes: text("notes").notNull().default(""),
  screenshotPath: text("screenshot_path"),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const teamBoardEntries = sqliteTable("team_board_entries", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  /** `note` or `link` */
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  /** Note body or URL when kind is link */
  content: text("content").notNull(),
  category: text("category").notNull().default(""),
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const teamBoardGlobalEntries = sqliteTable("team_board_global_entries", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  content: text("content").notNull(),
  category: text("category").notNull().default(""),
  pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const rustEntities = sqliteTable("rust_entities", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  entityId: integer("entity_id").notNull(),
  entityType: text("entity_type").notNull(),
  name: text("name").notNull(),
  displayName: text("display_name"),
  icon: text("icon"),
  settingsJson: text("settings_json"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const mapSensorMarkers = sqliteTable(
  "map_sensor_markers",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => rustServers.id, { onDelete: "cascade" }),
    /** `hbhf` or `seismic` */
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    x: real("x").notNull(),
    y: real("y").notNull(),
    radiusMeters: real("radius_meters").notNull(),
    /** Optional manual link to a paired Smart Alarm row (not a live sensor source). */
    alarmEntityDbId: text("alarm_entity_db_id").references(() => rustEntities.id, {
      onDelete: "set null",
    }),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    serverIdx: index("map_sensor_markers_server_idx").on(table.serverId),
  }),
);

export const switchGroups = sqliteTable("switch_groups", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  displayName: text("display_name"),
  chatCommand: text("chat_command"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const switchGroupMembers = sqliteTable(
  "switch_group_members",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => switchGroups.id, { onDelete: "cascade" }),
    entityId: text("entity_id")
      .notNull()
      .references(() => rustEntities.id, { onDelete: "cascade" }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.groupId, table.entityId] }),
  }),
);

export const deviceLibraryGroups = sqliteTable("device_library_groups", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  parentId: text("parent_id"),
  name: text("name").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const deviceLibraryMembers = sqliteTable(
  "device_library_members",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => deviceLibraryGroups.id, { onDelete: "cascade" }),
    entityId: text("entity_id")
      .notNull()
      .references(() => rustEntities.id, { onDelete: "cascade" }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.groupId, table.entityId] }),
  }),
);

export const automationRules = sqliteTable("automation_rules", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  triggerJson: text("trigger_json").notNull(),
  conditionsJson: text("conditions_json").notNull().default("[]"),
  actionsJson: text("actions_json").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const automationRuleTemplates = sqliteTable("automation_rule_templates", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  triggerJson: text("trigger_json").notNull(),
  conditionsJson: text("conditions_json").notNull().default("[]"),
  actionsJson: text("actions_json").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const switchScheduledJobs = sqliteTable("switch_scheduled_jobs", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  entityId: text("entity_id")
    .notNull()
    .references(() => rustEntities.id, { onDelete: "cascade" }),
  revertValue: integer("revert_value", { mode: "boolean" }).notNull(),
  runAt: integer("run_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const savedCameras = sqliteTable("saved_cameras", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  cameraId: text("camera_id").notNull(),
  label: text("label").notNull(),
  libraryGroupId: text("library_group_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const auditEvents = sqliteTable("audit_events", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  metadata: text("metadata"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const discordGuildChannels = sqliteTable(
  "discord_guild_channels",
  {
    guildId: text("guild_id").notNull(),
    purpose: text("purpose").notNull(),
    channelId: text("channel_id").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.guildId, table.purpose] }),
  }),
);

export const teamDeathLog = sqliteTable("team_death_log", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  steamId: text("steam_id").notNull(),
  name: text("name").notNull(),
  deathTime: integer("death_time").notNull(),
  x: integer("x"),
  y: integer("y"),
  grid: text("grid"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const teamConnectionLog = sqliteTable("team_connection_log", {
  id: text("id").primaryKey(),
  serverId: text("server_id")
    .notNull()
    .references(() => rustServers.id, { onDelete: "cascade" }),
  steamId: text("steam_id").notNull(),
  name: text("name").notNull(),
  event: text("event").notNull(),
  occurredAt: integer("occurred_at").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const discordBlacklist = sqliteTable("discord_blacklist", {
  id: text("id").primaryKey(),
  guildId: text("guild_id").notNull(),
  discordId: text("discord_id"),
  steamId: text("steam_id"),
  reason: text("reason").notNull().default(""),
  createdBy: text("created_by"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

export const discordLiveEmbeds = sqliteTable(
  "discord_live_embeds",
  {
    guildId: text("guild_id").notNull(),
    purpose: text("purpose").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.guildId, table.purpose] }),
  }),
);

export const pushSubscriptions = sqliteTable("push_subscriptions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/**
 * Shared, manually maintained crop/animal pool. Not tied to a rust server row —
 * entries carry their own serverLabel/wipe tag so the pool works offline.
 */
export const breedingEntries = sqliteTable("breeding_entries", {
  id: text("id").primaryKey(),
  /** `crop` or `animal` (immutable after create). */
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  /** Crop: lowercase crop name (berry variants allowed). Animal: cow | sheep. */
  species: text("species").notNull(),
  serverLabel: text("server_label").notNull(),
  /** Six GYHWX genes for crops; blank for animals. */
  genes: text("genes").notNull().default(""),
  traits: text("traits").notNull().default(""),
  /** Animal genotype JSON only; crops and legacy rows are null. */
  animalGenotypeJson: text("animal_genotype_json"),
  quantity: integer("quantity", { mode: "number" }).notNull().default(1),
  location: text("location").notNull(),
  available: integer("available", { mode: "boolean" }).notNull().default(true),
  sex: text("sex").notNull().default("unknown"),
  potential: text("potential").notNull().default(""),
  motherId: text("mother_id").references((): AnySQLiteColumn => breedingEntries.id, {
    onDelete: "set null",
  }),
  fatherId: text("father_id").references((): AnySQLiteColumn => breedingEntries.id, {
    onDelete: "set null",
  }),
  notes: text("notes").notNull().default(""),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

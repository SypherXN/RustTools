import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import path from "node:path";
import fs from "node:fs";
import { createDatabase, resolveDatabasePath, runMigrations } from "@rusttools/db";
import { users, sessions } from "@rusttools/db";
import { and, eq, gt } from "drizzle-orm";
import { createNotificationService, RustPlusManager } from "@rusttools/rustplus-client";
import { env, assertProductionDiscordGuildId, assertProductionDiscordRoles, assertProductionInternalApiKey, assertProductionRustPlusPairing, assertProductionSecrets } from "./config.js";
import { getSessionUser } from "./lib/auth.js";
import { resolveUserPermissions } from "./lib/discord-permissions.js";
import { isUserBlocked } from "./lib/user-access.js";
import { consumeWsToken } from "./lib/ws-tokens.js";
import { registerRoutes } from "./routes/index.js";
import { handleFcmNotification } from "./services/fcm-handler.js";
import { migrateLegacyFcmConfigIfNeeded, connectActiveFcmListener } from "./lib/fcm-credentials.js";
import { startFcmExpiryCleanup } from "./services/fcm-expiry-cleanup.js";
import { startPhase2Listeners } from "./services/phase2-listeners.js";
import { RaidDirectionService } from "./lib/raid-direction.js";
import { startInformationEmbedUpdater } from "./services/information-embed-updater.js";
import { startDataRetention } from "./services/data-retention.js";
import { reconnectStoredServers } from "./services/rustplus-bootstrap.js";
import { resumePendingProcgenParses } from "./lib/procgen-map.js";
import { WsHub } from "./services/ws-hub.js";
import { postDiscordMessage } from "./lib/discord-messages.js";

async function main() {
  assertProductionSecrets();
  assertProductionDiscordRoles();
  assertProductionDiscordGuildId();
  assertProductionInternalApiKey();
  assertProductionRustPlusPairing();

  const dbPath = resolveDatabasePath(env.databaseUrl);
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  runMigrations(env.databaseUrl);
  const db = createDatabase(`file:${dbPath}`);
  const wsHub = new WsHub();

  // Authoritative session check for one-use WS tokens so logout/blacklist/delete
  // immediately invalidates any previously minted token.
  const hasLiveSession = async (userId: string): Promise<boolean> => {
    const [session] = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))
      .limit(1);
    return Boolean(session);
  };

  const notifications = createNotificationService({
    discord: async (notification) => {
      await postDiscordMessage(notification);
    },
    webSocket: (msg) => wsHub.broadcast(msg.event, msg.payload),
  });

  const rustPlus = new RustPlusManager({
    notificationService: notifications,
  });

  // Created before routes so the map sensor activity endpoint can read the same session
  // the phase-2 listeners feed; no second subscriber or history store exists.
  const raidDirection = new RaidDirectionService(db, rustPlus, notifications);

  const app = Fastify({
    logger: { level: env.isDev ? "info" : "warn" },
    // Map drawings can include thousands of points; default 1 MB is too small.
    bodyLimit: 10 * 1024 * 1024,
  });

  await app.register(cors, {
    origin: env.corsOrigins,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  });
  await app.register(cookie, { secret: env.sessionSecret });
  await app.register(rateLimit, {
    max: env.apiRateLimitMax,
    timeWindow: "1 minute",
    allowList: (req) => req.method === "OPTIONS",
  });
  await app.register(websocket);

  app.get("/ws", { websocket: true }, async (socket, request) => {
    // Capture the global revocation watermark before any identity await. If the
    // user is revoked (logout/blacklist/deletion) while we authenticate, the final
    // synchronous check below refuses admission.
    const watermarkAtConnect = wsHub.currentWatermark();

    // Synchronous lifecycle guard; removed on every exit path in `finally` so we
    // do not leak listeners once admitted or rejected.
    let live = socket.readyState === 1;
    const markDead = () => {
      live = false;
    };
    socket.on("close", markDead);
    socket.on("error", markDead);
    const detachGuard = () => {
      socket.off("close", markDead);
      socket.off("error", markDead);
    };

    try {
      const query = request.query as { token?: string };
      let user = await getSessionUser(db, request);

      if (!user && query.token) {
        const userId = consumeWsToken(query.token);
        if (userId) {
          const [row] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
          // Keep the live-session guard for one-use tokens — logout/blacklist
          // delete sessions, so a consumed token cannot authorize a socket alone.
          user = row && (await hasLiveSession(userId)) ? row : null;
        }
      }

      if (!user) {
        socket.close(4401, "Unauthorized");
        return;
      }

      if (!live) return;

      // Resolve permissions once — the hub filters frames against this snapshot
      // and never re-queries Discord per broadcast.
      const permissions = await resolveUserPermissions(user.discordId);
      if (!permissions.view) {
        socket.close(4403, "Forbidden");
        return;
      }

      if (await isUserBlocked(db, user)) {
        socket.close(4403, "Forbidden");
        return;
      }

      // Final synchronous eligibility check: after every await, immediately before
      // registration, with no await in between.
      if (!live || socket.readyState !== 1) return;
      if (wsHub.isRevokedSince(user.id, watermarkAtConnect)) {
        socket.close(4401, "Unauthorized");
        return;
      }

      // add() re-applies the same predicate at the registration point.
      const admitted = wsHub.add(socket, {
        userId: user.id,
        permissions: {
          view: permissions.view,
          switch: permissions.switch,
          admin: permissions.admin,
        },
        sinceWatermark: watermarkAtConnect,
      });
      if (!admitted) {
        socket.close(4401, "Unauthorized");
        return;
      }

      socket.send(JSON.stringify({ event: "connected", payload: { ok: true } }));
    } finally {
      detachGuard();
    }
  });

  await registerRoutes(app, { db, rustPlus, wsHub, sensorActivity: raidDirection });

  rustPlus.startConnectionWatchdog();

  startPhase2Listeners(db, rustPlus, notifications, raidDirection);
  startInformationEmbedUpdater(db, rustPlus);
  startDataRetention(db);
  startFcmExpiryCleanup(db, rustPlus);

  rustPlus.startFcmListener((notification) => {
    void handleFcmNotification(db, rustPlus, notification, notifications).catch((err) => {
      app.log.error(err, "FCM notification handler failed");
    });
  });

  await migrateLegacyFcmConfigIfNeeded(db).catch((err) => {
    app.log.warn(err, "FCM legacy migration failed");
  });

  await app.listen({ port: env.apiPort, host: env.apiHost });
  app.log.info(`API listening on ${env.apiPublicUrl}`);

  void connectActiveFcmListener(db, rustPlus).catch((err) => {
    app.log.warn(err, "FCM listener connect failed — configure credentials in Settings → Admin");
  });

  void reconnectStoredServers(db, rustPlus).catch((err) => {
    app.log.error(err, "Rust+ reconnect on startup failed");
  });

  void resumePendingProcgenParses(db).catch((err) => {
    app.log.error(err, "Procgen parse resume on startup failed");
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info(`Shutting down (${signal})...`);
    try {
      await rustPlus.disconnectAll();
      await app.close();
    } catch (err) {
      app.log.error(err, "Shutdown error");
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("[API] Unhandled promise rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[API] Uncaught exception:", err);
});

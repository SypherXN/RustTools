import type { FastifyInstance } from "fastify";
import type { Database } from "@rusttools/db";
import type { RustPlusManager } from "@rusttools/rustplus-client";
import multipart from "@fastify/multipart";
import { buildMapTransform } from "@rusttools/shared";
import { requireCapability } from "../lib/auth.js";
import { parseTeamRoster, resolveWorldSizeForServer, getActiveServer } from "../lib/rust-data.js";
import type { SensorActivitySource } from "../lib/raid-direction.js";
import { sendAndPublishTeamChat } from "../lib/team-chat-outbound.js";
import { applyTeamTrackingWithSettings } from "../lib/team-tracker.js";
import { parseMonuments } from "../lib/map-markers.js";
import { registerServerRoutes as registerServerCoreRoutes } from "./servers.js";
import { registerMapOverlayRoutes } from "./map-overlays.js";
import { registerMapSensorRoutes } from "./map-sensors.js";
import { registerProcgenMapRoutes } from "./procgen-map.js";
import { registerTeamBoardRoutes } from "./team-board.js";

export async function registerServerRoutes(
  app: FastifyInstance,
  deps: { db: Database; rustPlus: RustPlusManager; sensorActivity: SensorActivitySource },
): Promise<void> {
  await app.register(multipart, {
    limits: { fileSize: 256 * 1024 * 1024 },
  });

  await registerServerCoreRoutes(app, deps);
  await registerMapOverlayRoutes(app, deps);
  await registerMapSensorRoutes(app, deps);
  await registerProcgenMapRoutes(app, deps);
  await registerTeamBoardRoutes(app, deps);

  app.get("/servers/active/map/image", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "view");
    if (!user) return;

    try {
      const map = await deps.rustPlus.getMap();
      return {
        map: {
          width: map.width,
          height: map.height,
          imageBase64: map.jpgImage?.toString("base64") ?? null,
        },
      };
    } catch (err) {
      return reply.status(503).send({
        error: err instanceof Error ? err.message : "Rust+ not connected",
      });
    }
  });

  app.get("/servers/active/map", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "view");
    if (!user) return;

    const { includeImage } = request.query as { includeImage?: string };
    const wantImage = includeImage === "1" || includeImage === "true";
    // Capture the target before any read so a switch during the read cannot label
    // server A's map with server B's identity (or team state).
    const epoch = deps.rustPlus.getConnectionEpoch();
    const activeServerId = deps.rustPlus.getStatus().activeServerId;
    const targetChanged = (): boolean =>
      deps.rustPlus.getConnectionEpoch() !== epoch ||
      deps.rustPlus.getStatus().activeServerId !== activeServerId;

    try {
      const map = await deps.rustPlus.getMap();
      const worldSize = await resolveWorldSizeForServer(deps.rustPlus, deps.db, activeServerId);
      const team = await deps.rustPlus.getTeamInfo();
      if (targetChanged()) {
        return reply
          .status(409)
          .send({ error: "Active server changed while loading the map" });
      }
      const transform = buildMapTransform(map, { mapSize: worldSize });
      const parsed = parseTeamRoster(team, worldSize);
      const tracked = await applyTeamTrackingWithSettings(deps.db, activeServerId, parsed, worldSize);
      if (targetChanged()) {
        return reply
          .status(409)
          .send({ error: "Active server changed while loading the map" });
      }
      return {
        map: {
          width: map.width,
          height: map.height,
          ...(wantImage ? { imageBase64: map.jpgImage?.toString("base64") ?? null } : {}),
        },
        transform,
        team: tracked.team.members,
        monuments: parseMonuments(map),
        serverId: activeServerId,
      };
    } catch (err) {
      return reply.status(503).send({
        error: err instanceof Error ? err.message : "Rust+ not connected",
      });
    }
  });

  app.post("/servers/active/chat", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "switch");
    if (!user) return;

    const { message } = request.body as { message?: string };
    if (!message?.trim()) {
      return reply.status(400).send({ error: "Message is required" });
    }

    try {
      const activeServer = await getActiveServer(deps.db);
      if (!activeServer) {
        return reply.status(503).send({ error: "No active server" });
      }

      const published = await sendAndPublishTeamChat(
        deps.rustPlus,
        activeServer.id,
        activeServer.playerId,
        user.discordUsername,
        message,
      );
      return { ok: true, message: published };
    } catch (err) {
      return reply.status(502).send({
        error: err instanceof Error ? err.message : "Failed to send team message",
      });
    }
  });
}

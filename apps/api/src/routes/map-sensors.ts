import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import type { Database } from "@rusttools/db";
import { fcmCredentials, mapSensorMarkers, rustEntities, rustServers } from "@rusttools/db";
import type {
  MapSensorActivityEntry,
  MapSensorActivityResponse,
  MapSensorKind,
  MapSensorListResponse,
  MapSensorMarker,
} from "@rusttools/shared";
import { requireCapability } from "../lib/auth.js";
import { generateId } from "../lib/ids.js";
import {
  forgetSensorMarkerLinkSeq,
  pruneSensorMarkerLinkSeq,
  recordSensorMarkerLinkSeq,
  sensorMarkerLinkSeqOf,
  type SensorActivitySource,
} from "../lib/raid-direction.js";

type SensorTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type SensorMarkerRow = typeof mapSensorMarkers.$inferSelect;
type Failure = { error: { status: number; message: string } };

/**
 * Geometry sanity limits, not gameplay ranges. Rust world positions and sensor
 * radii are meters; keeping magnitudes under Float32's exact-integer range (2^24)
 * keeps fractional meters meaningful in the 2D/3D renderers and avoids overflow
 * or precision loss. These caps sit far beyond any real or modded map size, so a
 * player-entered range is never clipped by a guessed gameplay value.
 */
const MAX_WORLD_COORDINATE = 1_000_000;
const MIN_RADIUS_METERS = 0.01;
const MAX_RADIUS_METERS = 1_000_000;

function parseSensorRow(row: SensorMarkerRow): MapSensorMarker {
  return {
    id: row.id,
    kind: row.kind as MapSensorKind,
    label: row.label,
    x: row.x,
    y: row.y,
    radiusMeters: row.radiusMeters,
    alarmEntityDbId: row.alarmEntityDbId,
    createdBy: row.createdBy,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

function expectedServerId(query: unknown): string | null {
  const value = (query as { serverId?: unknown } | null)?.serverId;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Coordinate is a finite meter value that survives a Float32 renderer. */
function isCoordinate(value: unknown): value is number {
  return (
    isFiniteNumber(value) &&
    Math.abs(value) <= MAX_WORLD_COORDINATE &&
    Number.isFinite(Math.fround(value))
  );
}

/** Radius is a meaningful positive meter value that survives a Float32 renderer. */
function isRadius(value: unknown): value is number {
  return (
    isFiniteNumber(value) &&
    value >= MIN_RADIUS_METERS &&
    value <= MAX_RADIUS_METERS &&
    Number.isFinite(Math.fround(value))
  );
}

function isSensorKind(value: unknown): value is MapSensorKind {
  return value === "hbhf" || value === "seismic";
}

function activeServerIdInTransaction(tx: SensorTransaction): string | null {
  const activeFcm = tx
    .select({ id: fcmCredentials.id })
    .from(fcmCredentials)
    .where(eq(fcmCredentials.isActive, true))
    .limit(1)
    .get();
  if (!activeFcm) return null;
  const server = tx
    .select({ id: rustServers.id })
    .from(rustServers)
    .where(and(eq(rustServers.isActive, true), eq(rustServers.fcmCredentialId, activeFcm.id)))
    .limit(1)
    .get();
  return server?.id ?? null;
}

/**
 * Every mutation must name the map's server. A switch between the map the user
 * is looking at and the active server is a conflict, not a silent write target.
 * Runs inside the same transaction as the write so pairing cannot change between
 * the check and the row change.
 */
function mutationTarget(tx: SensorTransaction, expected: string | null): { serverId: string } | Failure {
  if (!expected) {
    return { error: { status: 400, message: "serverId query parameter is required" } };
  }
  const activeServerId = activeServerIdInTransaction(tx);
  if (!activeServerId) {
    return { error: { status: 503, message: "No active server" } };
  }
  if (activeServerId !== expected) {
    return { error: { status: 409, message: "Active server changed; reload the map" } };
  }
  return { serverId: activeServerId };
}

/** Resolve an alarm link only by DB row id, server, and device type. */
function resolveAlarmEntityId(
  tx: SensorTransaction,
  serverId: string,
  value: unknown,
): { ok: true; id: string } | { ok: false } {
  if (typeof value !== "string" || value.trim().length === 0) return { ok: false };
  const row = tx
    .select({ id: rustEntities.id })
    .from(rustEntities)
    .where(
      and(
        eq(rustEntities.id, value.trim()),
        eq(rustEntities.serverId, serverId),
        eq(rustEntities.entityType, "smart_alarm"),
      ),
    )
    .limit(1)
    .get();
  return row ? { ok: true, id: row.id } : { ok: false };
}

export async function registerMapSensorRoutes(
  app: FastifyInstance,
  deps: { db: Database; sensorActivity: SensorActivitySource },
): Promise<void> {
  app.get("/servers/active/map/sensors", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "view");
    if (!user) return;

    // One snapshot for pairing, markers, and alarm options. DB-backed: a
    // disconnected Rust+ connection must not hide existing markers.
    const result = deps.db.transaction(
      (tx): { response: MapSensorListResponse } | Failure => {
        const activeServerId = activeServerIdInTransaction(tx);
        if (!activeServerId) {
          return { error: { status: 503, message: "No active server" } };
        }
        const sensors = tx
          .select()
          .from(mapSensorMarkers)
          .where(eq(mapSensorMarkers.serverId, activeServerId))
          .all();
        const alarms = tx
          .select({
            id: rustEntities.id,
            name: rustEntities.name,
            displayName: rustEntities.displayName,
          })
          .from(rustEntities)
          .where(
            and(
              eq(rustEntities.serverId, activeServerId),
              eq(rustEntities.entityType, "smart_alarm"),
            ),
          )
          .orderBy(rustEntities.name)
          .all();
        return {
          response: {
            serverId: activeServerId,
            sensors: sensors.map(parseSensorRow),
            smartAlarms: alarms.map((alarm) => ({
              id: alarm.id,
              label: alarm.displayName ?? alarm.name,
            })),
          },
        };
      },
    );
    if ("error" in result) {
      return reply.status(result.error.status).send({ error: result.error.message });
    }
    return result.response;
  });

  /**
   * Recent confirmed rising edges for the active map's sensors. This only associates a
   * paired alarm's rise with markers currently linked to it; it does not claim the alarm
   * (or any sensor) is still active or that a particular sensor fired.
   */
  app.get("/servers/active/map/sensors/activity", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "view");
    if (!user) return;
    reply.header("Cache-Control", "no-store");

    const expected = expectedServerId(request.query);
    if (!expected) {
      return reply.status(400).send({ error: "serverId query parameter is required" });
    }

    const pairing = deps.db.transaction(
      (tx): { serverId: string; markers: SensorMarkerRow[] } | Failure => {
        const activeServerId = activeServerIdInTransaction(tx);
        if (!activeServerId) {
          return { error: { status: 503, message: "No active server" } };
        }
        if (activeServerId !== expected) {
          return { error: { status: 409, message: "Active server changed; reload the map" } };
        }
        const markers = tx
          .select()
          .from(mapSensorMarkers)
          .where(eq(mapSensorMarkers.serverId, activeServerId))
          .all();
        return { serverId: activeServerId, markers };
      },
    );
    if ("error" in pairing) {
      return reply.status(pairing.error.status).send({ error: pairing.error.message });
    }

    const snapshot = deps.sensorActivity.readSensorActivity(pairing.serverId);
    const markersByAlarm = new Map<string, SensorMarkerRow[]>();
    for (const marker of pairing.markers) {
      if (!marker.alarmEntityDbId) continue;
      const list = markersByAlarm.get(marker.alarmEntityDbId);
      if (list) list.push(marker);
      else markersByAlarm.set(marker.alarmEntityDbId, [marker]);
    }

    const activity: MapSensorActivityEntry[] = [];
    pruneSensorMarkerLinkSeq();
    for (const receipt of snapshot.activity) {
      for (const marker of markersByAlarm.get(receipt.alarmEntityDbId) ?? []) {
        const linkSeq = sensorMarkerLinkSeqOf(marker.id);
        // A link change after the rise means this association postdates the edge.
        // Label/radius-only edits record no link sequence, so they keep the highlight.
        if (linkSeq !== null && linkSeq > receipt.seq) continue;
        activity.push({
          markerId: marker.id,
          alarmEntityDbId: receipt.alarmEntityDbId,
          roseAt: receipt.roseAt,
        });
      }
    }
    activity.sort((a, b) => b.roseAt - a.roseAt || a.markerId.localeCompare(b.markerId));

    const response: MapSensorActivityResponse = {
      serverId: pairing.serverId,
      asOf: snapshot.asOf,
      activity,
    };
    return response;
  });

  app.post("/servers/active/map/sensors", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "switch");
    if (!user) return;
    if (!isJsonObject(request.body)) {
      return reply.status(400).send({ error: "body must be a JSON object" });
    }

    const body = request.body;
    if (!isSensorKind(body.kind)) {
      return reply.status(400).send({ error: "kind must be hbhf or seismic" });
    }
    const kind = body.kind;
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) {
      return reply.status(400).send({ error: "label is required" });
    }
    if (!isCoordinate(body.x) || !isCoordinate(body.y)) {
      return reply.status(400).send({
        error: `x and y must be finite numbers within ±${MAX_WORLD_COORDINATE} meters`,
      });
    }
    const x = body.x;
    const y = body.y;
    if (!isRadius(body.radiusMeters)) {
      return reply.status(400).send({
        error: `radiusMeters must be between ${MIN_RADIUS_METERS} and ${MAX_RADIUS_METERS} meters`,
      });
    }
    const radiusMeters = body.radiusMeters;

    const expected = expectedServerId(request.query);
    const result = deps.db.transaction(
      (tx): { marker: MapSensorMarker; linked: boolean } | Failure => {
        const target = mutationTarget(tx, expected);
        if ("error" in target) return target;

        let alarmEntityDbId: string | null = null;
        if (body.alarmEntityDbId != null) {
          const alarm = resolveAlarmEntityId(tx, target.serverId, body.alarmEntityDbId);
          if (!alarm.ok) {
            return {
              error: {
                status: 400,
                message: "alarmEntityDbId must be a paired Smart Alarm on this server",
              },
            };
          }
          alarmEntityDbId = alarm.id;
        }

        const now = new Date();
        const row = tx
          .insert(mapSensorMarkers)
          .values({
            id: generateId(),
            serverId: target.serverId,
            kind,
            label,
            x,
            y,
            radiusMeters,
            alarmEntityDbId,
            createdBy: user.discordUsername,
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .get();
        return { marker: parseSensorRow(row!), linked: alarmEntityDbId !== null };
      },
    );
    if ("error" in result) {
      return reply.status(result.error.status).send({ error: result.error.message });
    }
    if (result.linked) {
      // Synchronous with the committed insert: no await before the link order is recorded.
      recordSensorMarkerLinkSeq(result.marker.id);
    }
    return reply.status(201).send(result.marker);
  });

  app.patch("/servers/active/map/sensors/:id", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "switch");
    if (!user) return;
    if (!isJsonObject(request.body)) {
      return reply.status(400).send({ error: "body must be a JSON object" });
    }

    const body = request.body;
    const { id } = request.params as { id: string };
    const expected = expectedServerId(request.query);

    const changes: { label?: string; radiusMeters?: number } = {};
    if (body.label !== undefined) {
      const label = typeof body.label === "string" ? body.label.trim() : "";
      if (!label) {
        return reply.status(400).send({ error: "label must be a nonempty string" });
      }
      changes.label = label;
    }
    if (body.radiusMeters !== undefined) {
      if (!isRadius(body.radiusMeters)) {
        return reply.status(400).send({
          error: `radiusMeters must be between ${MIN_RADIUS_METERS} and ${MAX_RADIUS_METERS} meters`,
        });
      }
      changes.radiusMeters = body.radiusMeters;
    }

    const result = deps.db.transaction(
      (tx): { marker: MapSensorMarker; linkChanged: boolean } | Failure => {
        const target = mutationTarget(tx, expected);
        if ("error" in target) return target;

        const existing = tx
          .select()
          .from(mapSensorMarkers)
          .where(
            and(
              eq(mapSensorMarkers.id, id),
              eq(mapSensorMarkers.serverId, target.serverId),
            ),
          )
          .limit(1)
          .get();
        if (!existing) {
          return { error: { status: 404, message: "Sensor not found" } };
        }
        if (body.kind !== undefined && body.kind !== existing.kind) {
          return { error: { status: 400, message: "kind cannot be changed" } };
        }

        const update: { label?: string; radiusMeters?: number; alarmEntityDbId?: string | null } = {
          ...changes,
        };
        if (body.alarmEntityDbId !== undefined) {
          if (body.alarmEntityDbId === null) {
            update.alarmEntityDbId = null;
          } else {
            const alarm = resolveAlarmEntityId(tx, target.serverId, body.alarmEntityDbId);
            if (!alarm.ok) {
              return {
                error: {
                  status: 400,
                  message: "alarmEntityDbId must be a paired Smart Alarm on this server",
                },
              };
            }
            update.alarmEntityDbId = alarm.id;
          }
        }

        const linkChanged =
          update.alarmEntityDbId !== undefined &&
          update.alarmEntityDbId !== existing.alarmEntityDbId;

        if (Object.keys(update).length > 0) {
          const row = tx
            .update(mapSensorMarkers)
            .set({ ...update, updatedAt: new Date() })
            .where(
              and(
                eq(mapSensorMarkers.id, id),
                eq(mapSensorMarkers.serverId, target.serverId),
              ),
            )
            .returning()
            .get();
          return { marker: parseSensorRow(row!), linkChanged };
        }
        return { marker: parseSensorRow(existing), linkChanged: false };
      },
    );
    if ("error" in result) {
      return reply.status(result.error.status).send({ error: result.error.message });
    }
    if (result.linkChanged) {
      // Synchronous with the committed update: no await before the link order is recorded.
      recordSensorMarkerLinkSeq(result.marker.id);
    }
    return result.marker;
  });

  app.delete("/servers/active/map/sensors/:id", async (request, reply) => {
    const user = await requireCapability(deps.db, request, reply, "switch");
    if (!user) return;

    const { id } = request.params as { id: string };
    const expected = expectedServerId(request.query);
    const result = deps.db.transaction((tx): { ok: true } | Failure => {
      const target = mutationTarget(tx, expected);
      if ("error" in target) return target;

      const deleted = tx
        .delete(mapSensorMarkers)
        .where(
          and(
            eq(mapSensorMarkers.id, id),
            eq(mapSensorMarkers.serverId, target.serverId),
          ),
        )
        .run();
      if (deleted.changes === 0) {
        return { error: { status: 404, message: "Sensor not found" } };
      }
      return { ok: true };
    });
    if ("error" in result) {
      return reply.status(result.error.status).send({ error: result.error.message });
    }
    forgetSensorMarkerLinkSeq(id);
    return { ok: true };
  });
}

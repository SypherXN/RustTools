import type { WebSocket } from "ws";
import type { UserPermissions } from "@rusttools/shared";

export interface WsClientMeta {
  userId: string;
  /**
   * Permissions resolved once at registration time. Frames are filtered against
   * this snapshot — it is never re-resolved per broadcast.
   */
  permissions: Pick<UserPermissions, "view" | "switch" | "admin">;
}

export interface WsAdmission extends WsClientMeta {
  /**
   * Global revocation watermark observed before identity resolution. If the user
   * was revoked after this watermark was captured, admission is refused — this is
   * the final synchronous eligibility check at the registration point.
   */
  sinceWatermark: number;
}

interface WsClient {
  socket: WebSocket;
  meta: WsClientMeta;
}

export class WsHub {
  private clients = new Map<WebSocket, WsClient>();
  // Monotonic global watermark, bumped on every revokeUser. Captured before an
  // async authentication flow so a revocation that lands while it is awaiting is
  // still detected at the final synchronous check.
  private watermark = 0;
  // Last watermark at which each user was revoked.
  private userRevokedAt = new Map<string, number>();

  /** Global revocation watermark. Compare against a value captured earlier. */
  currentWatermark(): number {
    return this.watermark;
  }

  /** True when `userId` was revoked after `sinceWatermark` was captured. */
  isRevokedSince(userId: string, sinceWatermark: number): boolean {
    return (this.userRevokedAt.get(userId) ?? 0) > sinceWatermark;
  }

  /**
   * Register a socket. Returns false (and registers nothing) when the socket is
   * already dead or the user has been revoked since `admission.sinceWatermark`.
   */
  add(socket: WebSocket, admission: WsAdmission): boolean {
    if (socket.readyState !== 1) return false;
    if (this.isRevokedSince(admission.userId, admission.sinceWatermark)) return false;

    this.clients.set(socket, {
      socket,
      meta: { userId: admission.userId, permissions: admission.permissions },
    });
    const cleanup = () => {
      this.clients.delete(socket);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
    return true;
  }

  /** Synchronously drop every socket for a user (logout, blacklist, deletion). */
  revokeUser(userId: string): void {
    this.watermark += 1;
    this.userRevokedAt.set(userId, this.watermark);
    for (const client of [...this.clients.values()]) {
      if (client.meta.userId !== userId) continue;
      this.clients.delete(client.socket);
      try {
        client.socket.close(4401, "Unauthorized");
      } catch {
        // socket already gone — nothing to do
      }
    }
  }

  broadcast(event: string, payload: unknown): void {
    const message = JSON.stringify({ event, payload });
    // Camera frames are input-capable (subscribe/input/shoot all require switch),
    // so never fan them out to view-only clients.
    const requireSwitch = event === "cameraFrame";
    for (const client of [...this.clients.values()]) {
      if (requireSwitch && !client.meta.permissions.switch) continue;
      if (client.socket.readyState !== 1) {
        this.clients.delete(client.socket);
        continue;
      }
      try {
        client.socket.send(message);
      } catch {
        // A dead socket must not abort delivery to the rest of the clients.
        this.clients.delete(client.socket);
      }
    }
  }

  size(): number {
    return this.clients.size;
  }
}

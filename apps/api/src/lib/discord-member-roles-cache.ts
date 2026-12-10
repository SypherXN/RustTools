import { env } from "../config.js";

/** How long to trust cached Discord member roles before re-fetching. */
const MEMBER_ROLE_CACHE_TTL_MS = 2 * 60 * 1000;

interface MemberRoleCacheEntry {
  roles: string[];
  expiresAt: number;
}

type FetchOutcome =
  | { kind: "ok"; roles: string[] }
  | { kind: "not_found" }
  | { kind: "transient" };

const memberRoleCache = new Map<string, MemberRoleCacheEntry>();
const memberRoleInflight = new Map<string, Promise<string[]>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchMemberRolesFromDiscord(discordUserId: string): Promise<FetchOutcome> {
  const guildId = env.discord.guildId;
  const token = env.discord.botToken;
  if (!guildId || !token) return { kind: "transient" };

  const url = `https://discord.com/api/guilds/${guildId}/members/${discordUserId}`;
  const headers = { Authorization: `Bot ${token}` };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) {
        const member = (await res.json()) as { roles?: string[] };
        return { kind: "ok", roles: member.roles ?? [] };
      }
      // The user is definitively not a member of the guild any more — evict cached
      // roles rather than continuing to trust a stale positive entry.
      if (res.status === 404) {
        return { kind: "not_found" };
      }
      if (res.status === 429 && attempt === 0) {
        const retryAfterSec = Number(res.headers.get("Retry-After") ?? "1");
        await sleep(Math.min(Math.max(retryAfterSec, 0.25), 5) * 1000);
        continue;
      }
      return { kind: "transient" };
    } catch {
      // Network error or malformed body (thrown fetch/parse) — treat as transient
      // so callers can fall back to last known roles instead of failing the request.
      return { kind: "transient" };
    }
  }

  return { kind: "transient" };
}

export async function getDiscordMemberRoles(discordUserId: string): Promise<string[]> {
  if (!env.discord.botToken || !env.discord.guildId) {
    return [];
  }

  const now = Date.now();
  const cached = memberRoleCache.get(discordUserId);
  if (cached && cached.expiresAt > now) {
    return cached.roles;
  }

  let inflight = memberRoleInflight.get(discordUserId);
  if (!inflight) {
    inflight = (async () => {
      const outcome = await fetchMemberRolesFromDiscord(discordUserId);
      if (outcome.kind === "ok") {
        memberRoleCache.set(discordUserId, {
          roles: outcome.roles,
          expiresAt: Date.now() + MEMBER_ROLE_CACHE_TTL_MS,
        });
        return outcome.roles;
      }
      if (outcome.kind === "not_found") {
        // Definitive: drop any cached positive roles and deny until they rejoin.
        memberRoleCache.delete(discordUserId);
        return [];
      }
      // Transient — re-read the cache now (not a pre-fetch snapshot) so a
      // concurrent invalidation during the fetch is honored.
      return memberRoleCache.get(discordUserId)?.roles ?? [];
    })().finally(() => {
      memberRoleInflight.delete(discordUserId);
    });
    memberRoleInflight.set(discordUserId, inflight);
  }

  return inflight;
}

export function invalidateDiscordMemberRoleCache(discordUserId?: string): void {
  if (discordUserId) {
    memberRoleCache.delete(discordUserId);
    return;
  }
  memberRoleCache.clear();
}

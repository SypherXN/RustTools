import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { ParsedTeamInfo, TeamApiResponse, TeamChatMessage, TeamConnectionEvent, TeamDeathEvent, TeamRosterMember } from "@rusttools/shared";
import {
  appendTeamChatMessage,
  resolveTeamChatSenderName,
  canBecomeTeamLeader,
  formatTeamAfkDuration,
  formatTeamConnectionAgo,
  formatTeamConnectionLabel,
  formatTeamDeathAgo,
  formatTeamSession,
  sortTeamRoster,
  teamMemberStatus,
} from "@rusttools/shared";
import { apiFetch } from "../lib/api";
import { invalidateApiCache, peekApiCache } from "../lib/api-cache";
import { LastUpdatedLine } from "../components/LastUpdatedLine";
import { RustText } from "../components/RustText";
import { formatTeamGridLocation } from "../lib/team-location";
import { useWebSocket } from "../hooks/WebSocketProvider";
import { useCan } from "../hooks/usePermissions";
import { useActiveServer } from "../hooks/useActiveServer";

export function TeamPage() {
  const [teamInfo, setTeamInfo] = useState<ParsedTeamInfo | null>(null);
  const [deaths, setDeaths] = useState<TeamDeathEvent[]>([]);
  const [deathHistory, setDeathHistory] = useState<TeamDeathEvent[]>([]);
  const [connections, setConnections] = useState<TeamConnectionEvent[]>([]);
  const [canPromote, setCanPromote] = useState(false);
  const [pairedPlayerId, setPairedPlayerId] = useState<string | null>(null);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [worldSize, setWorldSize] = useState<number | null>(null);
  const [messages, setMessages] = useState<TeamChatMessage[]>([]);
  const [chatMessage, setChatMessage] = useState("");
  const [sendingChat, setSendingChat] = useState(false);
  // Ref lock, not just state: a second synchronous Enter/click can run before
  // a state re-render commits, so only a ref reliably blocks re-entry.
  const sendingChatRef = useRef(false);
  const chatFeedRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [dataFetchedAt, setDataFetchedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const canSwitch = useCan("switch");
  const canAdmin = useCan("admin");
  const { epoch } = useActiveServer();

  const applyTeamPayload = useCallback((data: TeamApiResponse, fetchedAt = Date.now()) => {
    setTeamInfo(data.team);
    setDeaths(data.deaths);
    setCanPromote(data.canPromote);
    setPairedPlayerId(data.pairedPlayerId);
    if (data.worldSize > 0) {
      setWorldSize(data.worldSize);
    }
    setDataFetchedAt(fetchedAt);
    setError(null);
  }, []);

  const loadDeathHistory = useCallback(() => {
    const cached = peekApiCache<{ deaths: TeamDeathEvent[] }>("/servers/active/team/deaths");
    if (cached) setDeathHistory(cached.value.deaths);
    void apiFetch<{ deaths: TeamDeathEvent[] }>("/servers/active/team/deaths")
      .then((data) => setDeathHistory(data.deaths))
      .catch(() => {
        /* history optional when DB is empty or API unavailable */
      });
  }, []);

  const loadConnections = useCallback(() => {
    const cached = peekApiCache<{ connections: TeamConnectionEvent[] }>("/servers/active/team/connections");
    if (cached) setConnections(cached.value.connections);
    void apiFetch<{ connections: TeamConnectionEvent[] }>("/servers/active/team/connections")
      .then((data) => setConnections(data.connections))
      .catch(() => {
        /* connection log optional */
      });
  }, []);

  const loadChat = useCallback(() => {
    const cached = peekApiCache<{ messages: TeamChatMessage[] }>("/servers/active/team/chat");
    if (cached) setMessages(cached.value.messages);
    void apiFetch<{ messages: TeamChatMessage[] }>("/servers/active/team/chat")
      .then((data) => setMessages(data.messages))
      .catch(() => {
        /* chat history optional when Rust+ is disconnected */
      });
  }, []);

  const loadTeam = useCallback(() => {
    const cachedTeam = peekApiCache<TeamApiResponse>("/servers/active/team");
    if (cachedTeam) {
      applyTeamPayload(cachedTeam.value, cachedTeam.fetchedAt);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setRefreshing(true);

    void apiFetch<TeamApiResponse>("/servers/active/team")
      .then((data) => applyTeamPayload(data))
      .catch((err: Error) => {
        if (!cachedTeam) setError(err.message);
      })
      .finally(() => {
        setLoading(false);
        setRefreshing(false);
      });
    loadChat();
    loadDeathHistory();
    loadConnections();
  }, [applyTeamPayload, loadChat, loadDeathHistory, loadConnections]);

  const refreshTeamFallback = useCallback(() => {
    void apiFetch<TeamApiResponse>("/servers/active/team")
      .then(applyTeamPayload)
      .catch(() => {
        /* keep last good roster when Rust+ is briefly unavailable */
      });
  }, [applyTeamPayload]);

  useEffect(() => {
    loadTeam();
    const interval = setInterval(refreshTeamFallback, 60_000);
    return () => clearInterval(interval);
  }, [loadTeam, refreshTeamFallback, epoch]);

  useEffect(() => {
    const interval = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    chatFeedRef.current?.scrollTo({ top: chatFeedRef.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  useWebSocket((event, payload) => {
    if (event === "teamChat") {
      const p = payload as Partial<TeamChatMessage>;
      const text = p.message?.trim();
      if (!text) return;
      setMessages((prev) =>
        appendTeamChatMessage(prev, {
          steamId: p.steamId ?? "",
          name: p.name?.trim() || "Unknown",
          message: text,
          sentAt: p.sentAt ?? Math.floor(Date.now() / 1000),
        }),
      );
      return;
    }
    if (event === "teamConnection") {
      const entry = payload as TeamConnectionEvent;
      if (!entry?.steamId || !entry.occurredAt) return;
      setConnections((prev) => {
        const key = `${entry.steamId}-${entry.occurredAt}-${entry.event}`;
        if (prev.some((c) => `${c.steamId}-${c.occurredAt}-${c.event}` === key)) {
          return prev;
        }
        return [entry, ...prev].slice(0, 50);
      });
      return;
    }
    if (event === "teamChanged") {
      const p = payload as TeamApiResponse | null;
      if (p?.team?.members) {
        applyTeamPayload(p);
        setLoading(false);
        if (p.deaths?.length) {
          setDeathHistory(p.deaths);
        } else {
          loadDeathHistory();
        }
      } else {
        loadTeam();
      }
    }
  });

  const promoteLeader = async (member: TeamRosterMember) => {
    if (
      !window.confirm(
        `Make ${member.name} team leader? They must stay online and alive.`,
      )
    ) {
      return;
    }
    setPromotingId(member.steamId);
    setError(null);
    try {
      const data = await apiFetch<TeamApiResponse>("/servers/active/team/promote", {
        method: "POST",
        body: JSON.stringify({ steamId: member.steamId }),
      });
      invalidateApiCache("/servers/active/team");
      applyTeamPayload(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to promote team leader");
    } finally {
      setPromotingId(null);
    }
  };

  const sendChat = async () => {
    if (sendingChatRef.current) return;
    const text = chatMessage.trim();
    if (!text) return;
    sendingChatRef.current = true;
    setSendingChat(true);
    setError(null);
    try {
      const result = await apiFetch<{ ok: boolean; message?: TeamChatMessage }>(
        "/servers/active/chat",
        {
          method: "POST",
          body: JSON.stringify({ message: text }),
        },
      );
      invalidateApiCache("/servers/active/team/chat");
      setChatMessage("");
      if (result.message) {
        setMessages((prev) => appendTeamChatMessage(prev, result.message!));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send message");
    } finally {
      sendingChatRef.current = false;
      setSendingChat(false);
    }
  };

  const members = teamInfo ? sortTeamRoster(teamInfo.members) : [];
  const onlineCount = members.filter((m) => m.isOnline).length;

  return (
    <div>
      <header className="page-header">
        <h1>Team</h1>
        <p>Live roster and team chat.</p>
        <LastUpdatedLine fetchedAt={dataFetchedAt} refreshing={refreshing} />
        {pairedPlayerId && (
          <p className="muted team-paired-hint">
            Master bot paired as <code>{pairedPlayerId}</code>.
            {canPromote
              ? " RustTools can promote when the current leader has companion credentials or the bot is leader."
              : " Promote requires the current leader to link companion Rust+ in Settings, or hand leader to the bot."}
          </p>
        )}
      </header>

      {error && <div className="alert alert-error">{error}</div>}

      <div className="team-main-layout">
        <section className="card team-roster-panel">
          <h2>Roster ({onlineCount} online)</h2>
          {loading && members.length === 0 ? (
            <p className="muted">Loading team...</p>
          ) : members.length === 0 ? (
            <p className="muted">No team members returned. Make sure you are on a team in-game.</p>
          ) : (
            <ul className="team-roster">
              {members.map((m) => (
                <TeamRosterRow
                  key={m.steamId}
                  member={m}
                  worldSize={worldSize}
                  now={now}
                  canPromote={canPromote && canAdmin && canBecomeTeamLeader(m)}
                  promoting={promotingId === m.steamId}
                  onPromote={() => void promoteLeader(m)}
                />
              ))}
            </ul>
          )}
        </section>

        <section className="card team-chat-panel">
          <h2>Team Chat</h2>
          <p className="muted" style={{ marginTop: 0 }}>
            Type <code>!help</code> in team chat for the full command list.
          </p>
          <div className="chat-feed team-chat-feed" ref={chatFeedRef}>
            {messages.length === 0 && <p className="muted">No messages yet.</p>}
            {messages.map((msg) => (
              <p key={`${msg.steamId}-${msg.sentAt}-${msg.message}`} className="chat-line">
                <strong>
                  <RustText>{resolveTeamChatSenderName(msg, teamInfo?.members)}</RustText>
                </strong>
                : <RustText>{msg.message}</RustText>
              </p>
            ))}
          </div>
          {canSwitch ? (
            <div className="chat-row">
              <input
                type="text"
                value={chatMessage}
                onChange={(e) => setChatMessage(e.target.value)}
                placeholder="Message to team..."
                aria-label="Message to team"
                disabled={sendingChat}
                onKeyDown={(e) => {
                  // Block repeats; ignore IME composition Enter (Korean users).
                  if (e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  void sendChat();
                }}
              />
              <button
                type="button"
                onClick={() => void sendChat()}
                disabled={sendingChat}
              >
                {sendingChat ? "Sending…" : "Send"}
              </button>
            </div>
          ) : (
            <p className="muted">You need Switch permission to send team chat messages.</p>
          )}
        </section>
      </div>

      <section className="card" style={{ marginTop: "1rem" }}>
        <h2>Connection log</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Join and disconnect events are logged to Discord and this page (no in-game reply).
        </p>
        {connections.length === 0 ? (
          <p className="muted">No connection events recorded yet.</p>
        ) : (
          <ul className="team-death-list">
            {connections.map((entry) => (
              <TeamConnectionRow key={`${entry.steamId}-${entry.occurredAt}-${entry.event}`} entry={entry} now={now} />
            ))}
          </ul>
        )}
      </section>

      <section className="card" style={{ marginTop: "1rem" }}>
        <h2>Death history</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Persisted across sessions. Session tracker also shows {deaths.length} recent death
          {deaths.length === 1 ? "" : "s"} this run.
        </p>
        {deathHistory.length === 0 ? (
          <p className="muted">No deaths recorded yet.</p>
        ) : (
          <ul className="team-death-list">
            {deathHistory.map((death) => (
              <TeamDeathRow key={`${death.steamId}-${death.deathTime}`} death={death} now={now} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function TeamDeathRow({ death, now }: { death: TeamDeathEvent; now: number }) {
  const ago = formatTeamDeathAgo(death.deathTime, now);
  const location =
    death.grid ??
    (death.x != null && death.y != null ? `${Math.round(death.x)}, ${Math.round(death.y)}` : null);

  return (
    <li className="team-death-row">
      <div className="team-death-main">
        <strong>{death.name}</strong>
        {ago && <span className="muted">{ago}</span>}
      </div>
      {location && <span className="team-death-location muted">{location}</span>}
    </li>
  );
}

function TeamConnectionRow({ entry, now }: { entry: TeamConnectionEvent; now: number }) {
  const ago = formatTeamConnectionAgo(entry.occurredAt, now);
  const verb = entry.event === "connected" ? "Connected" : "Disconnected";

  return (
    <li className="team-death-row">
      <div className="team-death-main">
        <strong>{formatTeamConnectionLabel(entry)}</strong>
        {ago && <span className="muted">{ago}</span>}
      </div>
      <span className="team-death-location muted">{verb}</span>
    </li>
  );
}

function TeamRosterRow({
  member,
  worldSize,
  now,
  canPromote,
  promoting,
  onPromote,
}: {
  member: TeamRosterMember;
  worldSize: number | null;
  now: number;
  canPromote: boolean;
  promoting: boolean;
  onPromote: () => void;
}) {
  const status = teamMemberStatus(member);
  const location =
    worldSize != null ? formatTeamGridLocation(member, worldSize) : null;
  const session = formatTeamSession(member.spawnTime, member.isOnline, now);
  const deathAgo = status === "dead" ? formatTeamDeathAgo(member.deathTime, now) : null;
  const afkDuration = status === "afk" ? formatTeamAfkDuration(member.afkSince, now) : null;
  const canMap = member.locationKnown !== false && member.x != null && member.y != null;

  const statusParts: string[] = [];
  if (status === "offline") {
    statusParts.push("Offline");
  } else if (status === "dead") {
    statusParts.push("Dead");
    if (deathAgo) statusParts.push(deathAgo);
  } else if (status === "afk") {
    statusParts.push("AFK");
    if (afkDuration) statusParts.push(afkDuration);
  } else {
    statusParts.push("Active");
    if (session) statusParts.push(`online ${session}`);
  }

  const dotClass =
    status === "offline" ? "offline" : status === "dead" ? "dead" : status === "afk" ? "afk" : "online";

  return (
    <li className={`team-roster-row${status === "offline" ? " offline" : ""}`}>
      <div className="team-roster-main">
        <span className={`dot ${dotClass}`} />
        <div className="team-roster-ident">
          <div className="team-roster-name">
            <strong>{member.name}</strong>
            {member.isLeader && <span className="badge team-leader-badge">Leader</span>}
            {status === "dead" && <span className="badge team-dead-badge">Dead</span>}
            {status === "afk" && <span className="badge team-afk-badge">AFK</span>}
          </div>
          <div className="team-roster-meta muted">
            {statusParts.join(" · ")}
            {location ? ` · ${location}` : status !== "offline" ? " · Location unknown" : ""}
          </div>
        </div>
      </div>
      <div className="team-roster-actions">
        {canPromote && !member.isLeader && (
          <button
            type="button"
            className="btn-secondary team-promote-btn"
            disabled={promoting}
            onClick={onPromote}
          >
            {promoting ? "Promoting…" : "Make leader"}
          </button>
        )}
        {canMap && (
          <Link className="btn-secondary team-map-link" to={`/map?member=${member.steamId}`}>
            View on map
          </Link>
        )}
      </div>
    </li>
  );
}

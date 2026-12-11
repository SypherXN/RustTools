import type {
  AuthUserResponse,
  NotificationSettingsResponse,
  TeamApiResponse,
  TeamChatMessage,
  TeamDeathEvent,
  TeamRosterMember,
} from "@rusttools/shared";
import {
  ANIMAL_GRADES,
  ANIMAL_MODEL_VERSION,
  ANIMAL_TRAITS,
  aggregateStorageItemSearch,
  describeAnimalModel,
  expressedGrade,
  fitAnimalModel,
  mergeNotificationSettings,
  offspringTraitOdds,
  DEFAULT_AUTOMATION_BASE_SETTINGS,
  DEFAULT_SERVER_NOTIFICATION_SETTINGS,
  FULL_USER_PERMISSIONS,
  parseStorageEntityInfo,
  resolveStorageMonitorIcon,
  STORAGE_CONTAINER_ICON_CATALOG,
} from "@rusttools/shared";
import {
  animalGenotypeFromWire,
  type AnimalAnalysis,
  type BreedingWireEntry as BreedingEntry,
} from "./breeding-utils";

export function isDemoMode(): boolean {
  if (import.meta.env.VITE_DEMO_MODE === "true") return true;
  if (typeof window !== "undefined") {
    return new URLSearchParams(window.location.search).get("demo") === "1";
  }
  return false;
}

export const demoUser: AuthUserResponse = {
  user: {
    id: "demo-user",
    discordId: "000000000000000000",
    discordUsername: "Demo Player",
    discordAvatar: null,
    steamId: "76561198000000000",
  },
  linkedRust: true,
  linkedSteam: true,
  companionLinked: false,
  pendingLinkType: null,
  permissions: {
    view: FULL_USER_PERMISSIONS.view,
    switch: FULL_USER_PERMISSIONS.switch,
    admin: FULL_USER_PERMISSIONS.admin,
  },
  rolesConfigured: false,
};

export const demoServers = [
  {
    id: "demo-server-1",
    name: "US West — Demo Server",
    ip: "192.168.1.100",
    port: 28015,
    isActive: true,
  },
  {
    id: "demo-server-2",
    name: "EU Main — Backup",
    ip: "10.0.0.50",
    port: 28016,
    isActive: false,
  },
  {
    id: "demo-relay-1",
    name: "Relay demo (UUID pair)",
    ip: "",
    port: 0,
    isActive: false,
    companionServerId: "9ba06ad1-a8de-42be-924c-4023346e88bc",
  },
];

let demoNotificationSettings: NotificationSettingsResponse = {
  settings: { ...DEFAULT_SERVER_NOTIFICATION_SETTINGS },
  capabilities: {
    discordConfigured: true,
    rustPlusConnected: true,
    customAlarmSoundConfigured: false,
  },
};

const demoDeepSeaStatus = {
  phase: "closed" as const,
  isOpen: false,
  deepSeaMonumentCount: 0,
  openedAt: null,
  closedAt: Math.floor(Date.now() / 1000) - 3600,
  nextTransitionAt: Math.floor(Date.now() / 1000) + 3600,
  secondsRemaining: 3600,
  label: "Closed — opens in ~1h 0m",
  source: "estimated" as const,
};

export const demoDevices = [
  {
    id: "dev-1",
    entityId: 10001,
    entityType: "smart_switch",
    name: "Front Door",
    displayName: "Front Door Lights",
  },
  {
    id: "dev-2",
    entityId: 10002,
    entityType: "smart_switch",
    name: "SAM Site",
    displayName: "SAM Site",
  },
  {
    id: "dev-3",
    entityId: 10003,
    entityType: "smart_alarm",
    name: "Core Alarm",
    displayName: "Core Alarm",
  },
  {
    id: "dev-4",
    entityId: 10004,
    entityType: "storage_monitor",
    name: "Main TC",
    displayName: "Main TC",
  },
];

export const demoMonitors = [
  {
    id: "dev-4",
    name: "Main TC",
    displayName: "Main TC",
    entityId: 10004,
    icon: null as string | null,
  },
  {
    id: "dev-5",
    name: "Bunker Box",
    displayName: "Bunker Box",
    entityId: 10005,
    icon: null as string | null,
  },
];

export const demoTeam: TeamRosterMember[] = [
  {
    name: "Demo Player",
    steamId: "76561198000000000",
    isOnline: true,
    isLeader: true,
    isAlive: true,
    locationKnown: true,
    x: 820,
    y: 1450,
    spawnTime: Math.floor(Date.now() / 1000) - 2700,
    deathTime: null,
  },
  {
    name: "Teammate One",
    steamId: "76561198000000001",
    isOnline: true,
    isLeader: false,
    isAlive: false,
    locationKnown: true,
    x: 1100,
    y: 980,
    spawnTime: Math.floor(Date.now() / 1000) - 5400,
    deathTime: Math.floor(Date.now() / 1000) - 480,
  },
  {
    name: "Teammate Two",
    steamId: "76561198000000002",
    isOnline: false,
    isLeader: false,
    isAlive: true,
    locationKnown: true,
    x: 450,
    y: 620,
    spawnTime: null,
    deathTime: null,
  },
  {
    name: "Teammate Three",
    steamId: "76561198000000003",
    isOnline: true,
    isLeader: false,
    isAlive: true,
    locationKnown: true,
    x: 1550,
    y: 1200,
    spawnTime: Math.floor(Date.now() / 1000) - 900,
    deathTime: null,
    status: "afk" as const,
    afkSince: Math.floor(Date.now() / 1000) - 720,
  },
  {
    name: "Teammate Four",
    steamId: "76561198000000004",
    isOnline: false,
    isLeader: false,
    isAlive: true,
    locationKnown: false,
    x: 1000,
    y: 1000,
    spawnTime: null,
    deathTime: null,
  },
];

const demoChatNow = Math.floor(Date.now() / 1000);

export const demoTeamChat: TeamChatMessage[] = [
  {
    steamId: "76561198000000001",
    name: "Teammate One",
    message: "Anyone on for oil?",
    sentAt: demoChatNow - 600,
  },
  {
    steamId: "76561198000000000",
    name: "Demo Player",
    message: "Give me 10, heading to base",
    sentAt: demoChatNow - 420,
  },
  {
    steamId: "76561198000000003",
    name: "Teammate Three",
    message: "TC has 2 days upkeep",
    sentAt: demoChatNow - 180,
  },
];

export const demoTeamInfo = {
  leaderSteamId: "76561198000000000",
  members: demoTeam,
};

const demoNow = Math.floor(Date.now() / 1000);

export const demoTeamDeaths: TeamDeathEvent[] = [
  {
    steamId: "76561198000000001",
    name: "Teammate One",
    deathTime: demoNow - 480,
    x: 1100,
    y: 980,
    grid: "H6",
  },
  {
    steamId: "76561198000000005",
    name: "Teammate Five",
    deathTime: demoNow - 3600,
    x: 620,
    y: 1780,
    grid: "E11",
  },
  {
    steamId: "76561198000000002",
    name: "Teammate Two",
    deathTime: demoNow - 7200,
    grid: "C4",
    x: 450,
    y: 620,
  },
];

export const demoTeamResponse: TeamApiResponse = {
  team: demoTeamInfo,
  deaths: demoTeamDeaths,
  pairedPlayerId: "76561198000000000",
  canPromote: true,
  worldSize: 4000,
};

const demoBoardGlobalEntries = [
  {
    id: "demo-board-global-1",
    kind: "link" as const,
    title: "Team Discord",
    content: "https://discord.gg/example",
    category: "Links",
    pinned: true,
    createdBy: "DemoAdmin",
    createdAt: new Date(demoNow * 1000 - 172800000).toISOString(),
    updatedAt: new Date(demoNow * 1000 - 172800000).toISOString(),
  },
  {
    id: "demo-board-global-2",
    kind: "note" as const,
    title: "Team rules",
    content: "Be online for raid night. No offline raiding other teams on this server.",
    category: "Team",
    pinned: false,
    createdBy: "DemoAdmin",
    createdAt: new Date(demoNow * 1000 - 86400000).toISOString(),
    updatedAt: new Date(demoNow * 1000 - 86400000).toISOString(),
  },
];

const demoBoardEntries = [
  {
    id: "demo-board-1",
    kind: "note" as const,
    title: "Door codes",
    content: "Main airlock: 2580\nRoof: 4412",
    category: "Codes",
    pinned: true,
    createdBy: "DemoAdmin",
    createdAt: new Date(demoNow * 1000 - 86400000).toISOString(),
    updatedAt: new Date(demoNow * 1000 - 3600000).toISOString(),
  },
  {
    id: "demo-board-2",
    kind: "link" as const,
    title: "Base blueprint",
    content: "https://example.com/blueprint",
    category: "Links",
    pinned: false,
    createdBy: "DemoAdmin",
    createdAt: new Date(demoNow * 1000 - 43200000).toISOString(),
    updatedAt: new Date(demoNow * 1000 - 43200000).toISOString(),
  },
];

function demoBreedingStamp(offsetMinutes: number): string {
  return new Date(demoNow * 1000 - offsetMinutes * 60_000).toISOString();
}

let demoBreedingEntries: BreedingEntry[] = [
  {
    id: "demo-breed-1",
    kind: "crop",
    name: "AAA hemp",
    species: "hemp",
    serverLabel: "US West — wipe 4d",
    genes: "GGGYYY",
    traits: "",
    quantity: 24,
    location: "Base 2×2, ground floor planter",
    available: true,
    sex: "unknown",
    potential: "",
    motherId: null,
    fatherId: null,
    notes: "Banked clones, never let it hit crossbreed stage.",
    createdBy: "DemoAdmin",
    createdAt: demoBreedingStamp(2880),
    updatedAt: demoBreedingStamp(45),
  },
  {
    id: "demo-breed-2",
    kind: "crop",
    name: "Red berry batch B",
    species: "red berry",
    serverLabel: "US West — wipe 4d",
    genes: "YYYGGG",
    traits: "",
    quantity: 3,
    location: "Base 2×2, roof planters — ring the doorbell",
    available: true,
    sex: "unknown",
    potential: "",
    motherId: null,
    fatherId: null,
    notes: "",
    createdBy: "Teammate One",
    createdAt: demoBreedingStamp(1440),
    updatedAt: demoBreedingStamp(1440),
  },
  {
    id: "demo-breed-3",
    kind: "crop",
    name: "Potato starter pack",
    species: "potato",
    serverLabel: "EU Main — weekly",
    genes: "YYYHXG",
    traits: "",
    quantity: 0,
    location: "Outpost cabin floorside crate",
    available: true,
    sex: "unknown",
    potential: "",
    motherId: null,
    fatherId: null,
    notes: "All handed out, keep the card so new people can ask for a regrow.",
    createdBy: "DemoAdmin",
    createdAt: demoBreedingStamp(7200),
    updatedAt: demoBreedingStamp(1440),
  },
  {
    id: "demo-breed-4",
    kind: "crop",
    name: "Sunflower rows",
    species: "sunflower",
    serverLabel: "EU Main — weekly",
    genes: "XGGYYG",
    traits: "",
    quantity: 12,
    location: "Bandit camp hut — ask for Teammate Two",
    available: true,
    sex: "unknown",
    potential: "",
    motherId: null,
    fatherId: null,
    notes: "",
    createdBy: "Teammate Two",
    createdAt: demoBreedingStamp(360),
    updatedAt: demoBreedingStamp(360),
  },
  {
    id: "demo-breed-5",
    kind: "animal",
    name: "Daisy",
    species: "cow",
    serverLabel: "US West — wipe 4d",
    genes: "",
    traits: "Dark coat, docile near walls",
    animalGenotype: {
      traits: {
        dung: { a: "good", b: "bad" },
        yield: { a: "good", b: "okay" },
        fertility: { a: "good", b: "good" },
        hardiness: { a: "okay", b: "bad" },
      },
      markers: ["BESSIE", "JOHN"],
    },
    quantity: 1,
    location: "Stable wing, base 2×2 corral",
    available: true,
    sex: "female",
    potential: "High milk — seen filling pans quickly",
    motherId: "demo-breed-6",
    fatherId: "demo-breed-7",
    notes: "",
    createdBy: "DemoAdmin",
    createdAt: demoBreedingStamp(10080),
    updatedAt: demoBreedingStamp(2880),
  },
  {
    id: "demo-breed-6",
    kind: "animal",
    name: "Ole Bessie",
    species: "cow",
    serverLabel: "US West — wipe 4d",
    genes: "",
    traits: "Branded, huge frame",
    animalGenotype: {
      traits: {
        dung: { a: "okay", b: "bad" },
        yield: { a: "okay", b: "okay" },
        fertility: { a: "good", b: "okay" },
        hardiness: { a: "okay", b: "bad" },
      },
      markers: ["BESSIE", "NORTH"],
    },
    quantity: 1,
    location: "Stable wing, base 2×2 corral",
    available: true,
    sex: "female",
    potential: "",
    motherId: null,
    fatherId: null,
    notes: "Found at Dome on day 2.",
    createdBy: "DemoAdmin",
    createdAt: demoBreedingStamp(14400),
    updatedAt: demoBreedingStamp(10080),
  },
  {
    id: "demo-breed-7",
    kind: "animal",
    name: "Big John",
    species: "cow",
    serverLabel: "US West — wipe 4d",
    genes: "",
    traits: "Calmed fast with hemp",
    animalGenotype: {
      traits: {
        dung: { a: "good", b: "okay" },
        yield: { a: "good", b: "okay" },
        fertility: { a: "good", b: "okay" },
        hardiness: { a: "good", b: "okay" },
      },
      markers: ["JOHN", "SOUTH"],
    },
    quantity: 1,
    location: "Stable wing, base 2×2 corral",
    available: true,
    sex: "male",
    potential: "",
    motherId: null,
    fatherId: null,
    notes: "",
    createdBy: "Teammate One",
    createdAt: demoBreedingStamp(14400),
    updatedAt: demoBreedingStamp(10080),
  },
  {
    id: "demo-breed-8",
    kind: "animal",
    name: "Clover",
    species: "cow",
    serverLabel: "US West — wipe 4d",
    genes: "",
    traits: "Skittish, light coat",
    quantity: 1,
    location: "Stable wing, base 2×2 corral",
    available: true,
    sex: "unknown",
    potential: "",
    motherId: "demo-breed-6",
    fatherId: "demo-breed-7",
    notes: "Youngest offspring — shares parents with Daisy, so check lineage before pairing.",
    createdBy: "Teammate One",
    createdAt: demoBreedingStamp(4320),
    updatedAt: demoBreedingStamp(4320),
  },
  {
    id: "demo-breed-9",
    kind: "animal",
    name: "Wooly",
    species: "sheep",
    serverLabel: "EU Main — weekly",
    genes: "",
    traits: "Osprey-grey fleece",
    quantity: 1,
    location: "Wool shed behind supermarket",
    available: true,
    sex: "female",
    potential: "",
    motherId: null,
    fatherId: null,
    notes: "",
    createdBy: "Teammate Two",
    createdAt: demoBreedingStamp(10080),
    updatedAt: demoBreedingStamp(720),
  },
];

/** Derive evidence from the mutable demo pool so edits/deletes stay consistent. */
function demoAnimalAnalysis(): AnimalAnalysis {
  const animals = demoBreedingEntries.filter((entry) => entry.kind === "animal");
  const byId = new Map(animals.map((entry) => [entry.id, entry]));
  let withBothParents = 0;
  const births = animals.map((entry) => {
    const mother = entry.motherId ? byId.get(entry.motherId) : null;
    const father = entry.fatherId ? byId.get(entry.fatherId) : null;
    if (mother && father) withBothParents++;
    return {
      mother: mother?.animalGenotype ? animalGenotypeFromWire(mother.animalGenotype) : null,
      father: father?.animalGenotype ? animalGenotypeFromWire(father.animalGenotype) : null,
      offspring: entry.animalGenotype ? animalGenotypeFromWire(entry.animalGenotype) : null,
    };
  });
  const usableFor = (birth: (typeof births)[number], trait: (typeof ANIMAL_TRAITS)[number]) =>
    Boolean(birth.mother?.[trait] && birth.father?.[trait] && birth.offspring?.[trait]);
  const fitted = fitAnimalModel(births);
  const perTrait = ANIMAL_TRAITS.map((trait) => {
    const expressed = { bad: 0, okay: 0, good: 0 };
    const predicted = { bad: 0, okay: 0, good: 0 };
    let sampleSize = 0;
    for (const birth of births) {
      if (!usableFor(birth, trait)) continue;
      expressed[expressedGrade(birth.offspring![trait])!]++;
      const odds = offspringTraitOdds(birth.mother, birth.father, trait, fitted.params);
      for (const grade of ANIMAL_GRADES) predicted[grade] += odds[grade];
      sampleSize++;
    }
    if (sampleSize > 0) {
      for (const grade of ANIMAL_GRADES) predicted[grade] /= sampleSize;
    }
    return { trait, expressed, predicted: sampleSize >= 30 ? predicted : null, sampleSize };
  });
  const relatedPairs = { related: 0, unrelated: 0, unknown: 0 };
  // ponytail: O(n²) demo pair scan; index markers if large demo pools need it.
  for (let i = 0; i < animals.length; i++) {
    for (let j = i + 1; j < animals.length; j++) {
      const left = animals[i].animalGenotype?.markers;
      const right = animals[j].animalGenotype?.markers;
      if (!left || !right) relatedPairs.unknown++;
      else if (left.some((marker) => right.includes(marker))) relatedPairs.related++;
      else relatedPairs.unrelated++;
    }
  }
  return {
    coverage: {
      animals: animals.length,
      withBothParents,
      birthsUsable: births.filter((birth) => ANIMAL_TRAITS.some((trait) => usableFor(birth, trait))).length,
    },
    model: { version: ANIMAL_MODEL_VERSION, params: fitted.params, evidence: fitted.evidence },
    perTrait,
    relatedPairs,
    notes: [
      ...describeAnimalModel(fitted.params),
      "Trait samples compare recorded offspring with both parents' trait genotypes known; predictions require 30 samples per trait.",
      "Relatedness counts unordered pairs of distinct animals; missing markers are unknown.",
    ],
  };
}

export const demoMapSize = { width: 2000, height: 2000 };
export const demoMapTransform = {
  imageWidth: demoMapSize.width,
  imageHeight: demoMapSize.height,
  oceanMargin: 0,
  worldSize: demoMapSize.width,
};

export const demoMonuments = [
  { token: "airfield_display_name", name: "Airfield", x: 1200, y: 600 },
  { token: "launch_site_display_name", name: "Launch Site", x: 400, y: 1600 },
  { token: "outpost_display_name", name: "Outpost", x: 500, y: 800 },
  { token: "apartment_complex_display_name", name: "Apartment Complex", x: 900, y: 1100 },
];

export const demoStorageContents = {
  capacity: 24,
  hasProtection: true,
  protectionExpiry: Math.floor(Date.now() / 1000) + 72 * 3600,
  items: [
    { itemId: 69511070, quantity: 12500 },
    { itemId: -151838493, quantity: 48000 },
    { itemId: -2099697608, quantity: 22000 },
    { itemId: -1581843485, quantity: 3400 },
    { itemId: 1545779598, quantity: 2 },
    { itemId: -1211166256, quantity: 256 },
    { itemId: 317398316, quantity: 42 },
    { itemId: -932201673, quantity: 890 },
  ],
};

function enrichDemoMonitor(monitor: (typeof demoMonitors)[number]) {
  const info = monitor.id === "dev-5" ? demoBunkerStorage : demoStorageContents;
  const parsed = parseStorageEntityInfo(info);
  const resolved = resolveStorageMonitorIcon({ savedIcon: monitor.icon, parsed });
  return {
    ...monitor,
    containerKind: resolved.kind,
    iconShortname: resolved.shortname,
    iconUrl: resolved.iconUrl,
    iconName: resolved.name,
    iconAutoDetected: resolved.autoDetected,
  };
}

export const demoBunkerStorage = {
  capacity: 48,
  items: [
    { itemId: -1581843485, quantity: 12000 },
    { itemId: 69511070, quantity: 8000 },
    { itemId: -932201673, quantity: 1500 },
    { itemId: 1545779598, quantity: 1 },
  ],
};

export const demoAuditEvents = [
  {
    id: "audit-1",
    userId: "demo-user",
    action: "device.toggle",
    targetType: "smart_switch",
    targetId: "10001",
    metadata: JSON.stringify({ value: true, source: "web" }),
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
  },
  {
    id: "audit-2",
    userId: "demo-user",
    action: "device.rename",
    targetType: "smart_switch",
    targetId: "10001",
    metadata: JSON.stringify({ displayName: "Front Door Lights" }),
    createdAt: new Date(Date.now() - 7200_000).toISOString(),
  },
  {
    id: "audit-3",
    userId: null,
    action: "automation.night_lights",
    targetType: "smart_switch",
    targetId: "10002",
    metadata: JSON.stringify({ value: true, reason: "night" }),
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
  },
];

let demoSwitchStates: Record<string, boolean> = {
  "dev-1": true,
  "dev-2": false,
};

let demoRustPlusConnected = true;

export function demoHandleApi<T>(path: string, init?: RequestInit): T | Promise<T> {
  const method = init?.method ?? "GET";
  const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};

  const ok = { ok: true } as T;
  const boardEntry = () =>
    ({
      id: "demo-board-new",
      kind: body.kind ?? "note",
      title: body.title ?? "New entry",
      content: body.content ?? "",
      category: typeof body.category === "string" ? body.category : "",
      pinned: Boolean(body.pinned),
      createdBy: "DemoAdmin",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }) as T;

  // ── Auth / health ────────────────────────────────────────────────────
  if (path === "/auth/me") return demoUser as T;
  if (path === "/auth/logout" || path === "/auth/link-rust") return ok;
  if (path === "/auth/ws-token") return { token: "demo-ws-token" } as T;

  if (path === "/health") {
    return {
      status: "ok",
      rustplus: {
        connected: demoRustPlusConnected,
        activeServerId: demoRustPlusConnected ? "demo-server-1" : null,
      },
      fcm: {
        listening: true,
        configured: true,
        daysRemaining: 45,
        warning: false,
        expired: false,
        expiresAt: new Date(Date.now() + 45 * 86400000).toISOString(),
      },
    } as T;
  }

  // ── Admin (prefix catch-all after specific fixtures) ─────────────────
  const demoFcmNow = Date.now();
  const demoFcmHealthyCompanion = {
    configured: true,
    steamId: "76561198000000000",
    issuedAt: new Date(demoFcmNow - 5 * 86400000).toISOString(),
    expiresAt: new Date(demoFcmNow + 9 * 86400000).toISOString(),
    daysRemaining: 9,
    expired: false,
    warning: false,
  };
  if (path === "/admin/fcm-credentials") {
    return {
      credentials: [
        {
          id: "demo-fcm",
          label: "Demo master",
          isActive: true,
          registeredAt: new Date().toISOString(),
          expiresAt: new Date(demoFcmNow + 45 * 86400000).toISOString(),
          daysRemaining: 45,
          warning: false,
          expired: false,
          listening: true,
          serverCount: 1,
          activeServerName: "Demo Server",
          masterPlayerId: "76561198000000000",
          companion: demoFcmHealthyCompanion,
        },
        {
          id: "demo-fcm-relay-expired",
          label: "Forgotten login slot",
          isActive: false,
          registeredAt: new Date().toISOString(),
          expiresAt: new Date(demoFcmNow + 30 * 86400000).toISOString(),
          daysRemaining: 30,
          warning: false,
          expired: false,
          listening: false,
          serverCount: 0,
          activeServerName: null,
          masterPlayerId: "76561198000000001",
          companion: {
            configured: true,
            steamId: "76561198000000001",
            issuedAt: new Date(demoFcmNow - 20 * 86400000).toISOString(),
            expiresAt: new Date(demoFcmNow - 6 * 86400000).toISOString(),
            daysRemaining: 0,
            expired: true,
            warning: false,
          },
        },
        {
          id: "demo-fcm-push-only",
          label: "Push-only slot",
          isActive: false,
          registeredAt: new Date().toISOString(),
          expiresAt: new Date(demoFcmNow + 10 * 86400000).toISOString(),
          daysRemaining: 10,
          warning: true,
          expired: false,
          listening: false,
          serverCount: 0,
          activeServerName: null,
          masterPlayerId: null,
        },
      ],
    } as T;
  }

  if (path === "/admin/fcm-status") {
    return {
      configured: true,
      listening: true,
      registeredAt: new Date().toISOString(),
      expiresAt: new Date(demoFcmNow + 45 * 86400000).toISOString(),
      daysRemaining: 45,
      warning: false,
      expired: false,
      companion: demoFcmHealthyCompanion,
    } as T;
  }

  if (path === "/admin/users") {
    return {
      users: [
        {
          id: "demo-user-1",
          discordId: "123456789012345678",
          discordUsername: "DemoAdmin",
          steamId: "76561198000000000",
          createdAt: new Date().toISOString(),
          blocked: false,
        },
      ],
    } as T;
  }

  if (path === "/admin/blacklist") {
    if (method === "POST") {
      return {
        ok: true,
        entry: {
          id: "demo-block-1",
          guildId: "demo",
          discordId: null,
          steamId: null,
          reason: "",
          createdBy: null,
          createdAt: new Date().toISOString(),
        },
      } as T;
    }
    return { entries: [] } as T;
  }

  if (path === "/admin/data-reset" && method === "POST" && (body as { scope?: string }).scope === "farming_pool") {
    demoBreedingEntries = [];
    return {
      ok: true,
      scope: "farming_pool",
      detail: "Cleared all crop and animal pool records across all servers and wipes",
    } as T;
  }

  if (path.startsWith("/admin/")) {
    if (method === "GET") return { ok: true, entries: [], users: [], credentials: [] } as T;
    return ok;
  }

  // ── Servers ──────────────────────────────────────────────────────────
  if (path === "/servers") return { servers: demoServers } as T;

  const activateMatch = path.match(/^\/servers\/([^/]+)\/activate$/);
  if (activateMatch && method === "POST") {
    for (const s of demoServers) {
      s.isActive = s.id === activateMatch[1];
    }
    return ok;
  }

  const deleteMatch = path.match(/^\/servers\/([^/]+)$/);
  if (deleteMatch && method === "DELETE") {
    const idx = demoServers.findIndex((s) => s.id === deleteMatch[1]);
    if (idx >= 0) demoServers.splice(idx, 1);
    return { ok: true, name: "Demo Server", wasActive: false } as T;
  }

  if (path === "/servers/active/rustplus/disconnect" && method === "POST") {
    demoRustPlusConnected = false;
    return { ok: true, rustplus: { connected: false, activeServerId: null } } as T;
  }

  if (path === "/servers/active/rustplus/reconnect" && method === "POST") {
    demoRustPlusConnected = true;
    return { ok: true, rustplus: { connected: true, activeServerId: "demo-server-1" } } as T;
  }

  if (path === "/servers/active/info") {
    return {
      info: { name: "US West — Demo Server", players: 87, maxPlayers: 200, queuedPlayers: 3 },
      wipe: { label: "4d 12h", secondsRemaining: 388_800 },
      mapMeta: {
        seed: 123456789,
        salt: 987654321,
        mapName: "Procedural Map",
        mapSize: 4500,
      },
      connectString: "client.connect demo.rusttools.local:28015",
    } as T;
  }

  if (path === "/servers/active/time") {
    return { time: { time: "14:32", isDay: true } } as T;
  }

  if (path === "/servers/active/deepsea") {
    return { status: demoDeepSeaStatus } as T;
  }

  if (path === "/servers/active/notifications/alarm-sound/status") {
    return { configured: false, originalName: null, mimeType: null, uploadedAt: null } as T;
  }

  if (path === "/servers/active/notifications") {
    if (method === "PATCH") {
      const patch = body as Parameters<typeof mergeNotificationSettings>[1];
      demoNotificationSettings = {
        ...demoNotificationSettings,
        settings: mergeNotificationSettings(demoNotificationSettings.settings, patch),
      };
      return demoNotificationSettings as T;
    }
    return demoNotificationSettings as T;
  }

  // ── Board (prefix) ───────────────────────────────────────────────────
  if (path === "/board/global") {
    if (method === "GET") return { entries: demoBoardGlobalEntries } as T;
    if (method === "POST") return boardEntry();
  }
  if (path === "/servers/active/board") {
    if (method === "GET") return { entries: demoBoardEntries } as T;
    if (method === "POST") return boardEntry();
  }
  if (path.startsWith("/board/") || path.startsWith("/servers/active/board/")) {
    return ok;
  }

  // ── Breeding (shared pool, session-scoped writes) ────────────────────
  const breedingError = (candidate: Record<string, unknown>, selfId: string | null): string | null => {
    const isUpdate = selfId !== null;
    if (candidate.kind !== "crop" && candidate.kind !== "animal") return "kind must be crop or animal";
    const requiredText = candidate.name && candidate.species && candidate.serverLabel && candidate.location;
    if (!requiredText) return "name, species, serverLabel and location are required";
    if (candidate.kind === "crop") {
      if (candidate.animalGenotype !== undefined) return "animalGenotype is only supported on animal entries";
      const genes = typeof candidate.genes === "string" ? candidate.genes.trim().toUpperCase() : "";
      if (!/^[GYHWX]{6}$/.test(genes)) return "genes must be exactly six characters from GYHWX";
      if (typeof candidate.quantity !== "number" || !Number.isInteger(candidate.quantity) || candidate.quantity < 0) {
        return "quantity must be a non-negative integer";
      }
    } else {
      if (candidate.quantity !== 1) return "quantity must be 1 for animals";
      if (candidate.species !== "cow" && candidate.species !== "sheep") {
        return "animal species must be cow or sheep";
      }
      if (candidate.animalGenotype !== undefined) {
        const object = (value: unknown): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && !Array.isArray(value);
        const genotype = candidate.animalGenotype;
        if (!object(genotype) || Object.keys(genotype).some((key) => key !== "traits" && key !== "markers") ||
            !object(genotype.traits)) return "Invalid animalGenotype";
        for (const [trait, pair] of Object.entries(genotype.traits)) {
          if (!ANIMAL_TRAITS.some((value) => value === trait)) return "Invalid animalGenotype";
          if (pair === null) continue;
          if (!object(pair) || Object.keys(pair).some((key) => key !== "a" && key !== "b") ||
              !ANIMAL_GRADES.some((grade) => grade === pair.a) ||
              !ANIMAL_GRADES.some((grade) => grade === pair.b)) return "Invalid animalGenotype";
        }
        if (Object.hasOwn(genotype, "markers")) {
          const markers = genotype.markers;
          if (!Array.isArray(markers) || markers.length !== 2 || markers.some((marker) =>
            typeof marker !== "string" || !marker.trim() || marker.length > 8,
          )) return "Invalid animalGenotype";
        }
      }
    }
    for (const [key, label, sexes] of [
      ["motherId", "Mother", ["female", "unknown"]],
      ["fatherId", "Father", ["male", "unknown"]],
    ] as const) {
      const parentId = candidate[key];
      if (!parentId) continue;
      if (parentId === selfId) return `${label} cannot be the entry itself`;
      const parent = demoBreedingEntries.find((entry) => entry.id === parentId);
      if (!parent) return `${label} entry not found`;
      if (parent.kind !== "animal") return `${label} must reference an animal entry`;
      if (parent.species !== candidate.species) return `${label} must be the same species`;
      if (parent.serverLabel !== candidate.serverLabel) return `${label} must be on the same serverLabel`;
      if (!sexes.some((sex) => sex === parent.sex)) return `${label} must be ${sexes[0]} or unknown`;
      // Cycle check: parent must not lead back to self
      if (isUpdate) {
        const seen = new Set<string>();
        const stack = [parentId as string];
        while (stack.length > 0) {
          const current = stack.pop()!;
          if (current === selfId) return "Parent reference would create a cycle";
          if (seen.has(current)) continue;
          seen.add(current);
          const node = demoBreedingEntries.find((entry) => entry.id === current);
          if (node?.motherId) stack.push(node.motherId);
          if (node?.fatherId) stack.push(node.fatherId);
        }
      }
    }
    return null;
  };

  const breedingBaseEntry = (candidate: Record<string, unknown>, base?: BreedingEntry): Record<string, unknown> => ({
    kind: base?.kind ?? candidate.kind,
    name: candidate.name ?? base?.name ?? "",
    species: typeof candidate.species === "string" ? candidate.species.trim().toLowerCase() : (base?.species ?? ""),
    serverLabel: typeof candidate.serverLabel === "string" ? candidate.serverLabel.trim() : (base?.serverLabel ?? ""),
    genes: base?.genes === "" && base?.kind === "animal" ? "" : (typeof candidate.genes === "string" ? candidate.genes.trim().toUpperCase() : (base?.genes ?? "")),
    traits: typeof candidate.traits === "string" ? candidate.traits.trim() : (base?.traits ?? ""),
    ...(Object.hasOwn(candidate, "animalGenotype")
      ? { animalGenotype: candidate.animalGenotype }
      : base?.animalGenotype ? { animalGenotype: base.animalGenotype } : {}),
    quantity: base?.kind === "animal" ? 1 : (candidate.quantity ?? base?.quantity ?? 1),
    location: typeof candidate.location === "string" ? candidate.location.trim() : (base?.location ?? ""),
    available: base?.quantity === 0 && candidate.quantity === undefined ? base.available : (candidate.available ?? base?.available ?? true),
    sex: candidate.sex ?? base?.sex ?? "unknown",
    potential: typeof candidate.potential === "string" ? candidate.potential.trim() : (base?.potential ?? ""),
    motherId: candidate.motherId !== undefined ? candidate.motherId : (base?.motherId ?? null),
    fatherId: candidate.fatherId !== undefined ? candidate.fatherId : (base?.fatherId ?? null),
    notes: typeof candidate.notes === "string" ? candidate.notes.trim() : (base?.notes ?? ""),
  });

  const breedingEntry = (data: Record<string, unknown>, id: string, createdBy: string): BreedingEntry => {
    const now = new Date().toISOString();
    return {
      id,
      kind: data.kind as BreedingEntry["kind"],
      name: String(data.name ?? ""),
      species: String(data.species ?? ""),
      serverLabel: String(data.serverLabel ?? ""),
      genes: String(data.genes ?? ""),
      traits: String(data.traits ?? ""),
      ...(data.kind === "animal" && data.animalGenotype !== undefined
        ? { animalGenotype: data.animalGenotype as BreedingEntry["animalGenotype"] } : {}),
      quantity: typeof data.quantity === "number" ? data.quantity : 1,
      location: String(data.location ?? ""),
      available: Boolean(data.available),
      sex: (data.sex as BreedingEntry["sex"]) ?? "unknown",
      potential: String(data.potential ?? ""),
      motherId: (data.motherId as string | null) ?? null,
      fatherId: (data.fatherId as string | null) ?? null,
      notes: String(data.notes ?? ""),
      createdBy,
      createdAt: now,
      updatedAt: now,
    };
  };

  if (path === "/breeding/analysis/animals" && method === "GET") return demoAnimalAnalysis() as T;

  if (path === "/breeding") {
    if (method === "GET") return { entries: [...demoBreedingEntries] } as T;
    if (method === "POST") {
      const base = breedingBaseEntry(body);
      const problem = breedingError(base, null);
      if (problem) throw new Error(problem);
      const entry = breedingEntry(base, `demo-breed-${Date.now()}`, "Demo Player");
      demoBreedingEntries.push(entry);
      return entry as T;
    }
  }

  const breedingIdMatch = path.match(/^\/breeding\/([^/]+)$/);
  if (breedingIdMatch) {
    const id = breedingIdMatch[1];
    const index = demoBreedingEntries.findIndex((entry) => entry.id === id);
    if (method === "PATCH") {
      if (index < 0) throw new Error("Entry not found");
      const existing = demoBreedingEntries[index]!;
      const base = breedingBaseEntry(body, existing);
      const problem = breedingError(base, id);
      if (problem) throw new Error(problem);
      // Deleting a parent is handled here too: clear links pointing at removed ids
      if (base.available === false || (typeof base.quantity === "number" && base.quantity === 0)) {
        base.available = false;
      }
      const updated: BreedingEntry = {
        ...existing,
        kind: existing.kind,
        name: String(base.name ?? existing.name),
        species: String(base.species ?? existing.species),
        serverLabel: String(base.serverLabel ?? existing.serverLabel),
        genes: String(base.genes ?? ""),
        traits: String(base.traits ?? ""),
        ...(existing.kind === "animal" && base.animalGenotype !== undefined
          ? { animalGenotype: base.animalGenotype as BreedingEntry["animalGenotype"] } : {}),
        quantity: typeof base.quantity === "number" ? base.quantity : existing.quantity,
        location: String(base.location ?? existing.location),
        available: Boolean(base.available),
        sex: (base.sex as BreedingEntry["sex"]) ?? existing.sex,
        potential: String(base.potential ?? ""),
        motherId: (base.motherId as string | null) ?? null,
        fatherId: (base.fatherId as string | null) ?? null,
        notes: String(base.notes ?? ""),
        updatedAt: new Date().toISOString(),
      };
      demoBreedingEntries[index] = updated;
      return updated as T;
    }
    if (method === "DELETE") {
      if (index < 0) throw new Error("Entry not found");
      demoBreedingEntries.splice(index, 1);
      for (const entry of demoBreedingEntries) {
        if (entry.motherId === id) entry.motherId = null;
        if (entry.fatherId === id) entry.fatherId = null;
      }
      return { ok: true } as T;
    }
  }

  // ── Team ─────────────────────────────────────────────────────────────
  if (path === "/servers/active/team") return demoTeamResponse as T;
  if (path === "/servers/active/team/deaths") return { deaths: demoTeamDeaths } as T;
  if (path === "/servers/active/team/connections") {
    return {
      connections: [
        {
          steamId: "76561198000000002",
          name: "Teammate Two",
          event: "connected",
          occurredAt: demoNow - 900,
        },
        {
          steamId: "76561198000000003",
          name: "Teammate Three",
          event: "disconnected",
          occurredAt: demoNow - 1800,
        },
      ],
    } as T;
  }
  if (path === "/servers/active/team/chat") return { messages: demoTeamChat } as T;

  if (path === "/servers/active/team/promote" && method === "POST") {
    const targetId = (body as { steamId?: string }).steamId;
    const target = demoTeam.find((m) => m.steamId === targetId);
    if (!target || target.isLeader) {
      throw new Error("Cannot promote that player");
    }
    const promotedTeam = {
      leaderSteamId: target.steamId,
      members: demoTeam.map((m) => ({
        ...m,
        isLeader: m.steamId === target.steamId,
      })),
    };
    demoTeamInfo.leaderSteamId = promotedTeam.leaderSteamId;
    demoTeamInfo.members = promotedTeam.members;
    return {
      ...demoTeamResponse,
      team: promotedTeam,
      canPromote: false,
      pairedPlayerId: target.steamId,
    } as T;
  }

  // ── Map ──────────────────────────────────────────────────────────────
  if (path === "/servers/active/map" || path.startsWith("/servers/active/map?")) {
    return {
      map: { width: demoMapSize.width, height: demoMapSize.height, imageBase64: null },
      transform: demoMapTransform,
      team: demoTeam,
      monuments: demoMonuments,
      serverId: "demo",
    } as T;
  }
  if (path === "/servers/active/map/sensors") {
    return { serverId: "demo", sensors: [], smartAlarms: [] } as T;
  }
  if (path === "/servers/active/map/image") {
    return { map: { width: demoMapSize.width, height: demoMapSize.height, imageBase64: null } } as T;
  }
  if (path === "/servers/active/map/overlays") {
    return { drawings: [], pins: [] } as T;
  }
  if (path === "/servers/active/map/procgen/status") {
    return {
      uploaded: false,
      uploadedAt: null,
      parsedAt: null,
      parseStatus: null,
      parseError: null,
      mapSeed: null,
      mapWorldSize: null,
      serverSeed: 123456789,
      serverMapSize: demoMapTransform.worldSize,
      seedMatch: null,
      sizeMatch: null,
      overlays: [],
    } as T;
  }
  if (path.startsWith("/servers/active/map/procgen/")) {
    throw new Error("Procgen map features require a .map upload (disabled in demo mode)");
  }

  // ── Chat ─────────────────────────────────────────────────────────────
  if (path === "/servers/active/chat" && method === "POST") {
    const text = (body as { message?: string }).message?.trim();
    if (text) {
      demoTeamChat.push({
        steamId: demoUser.user.steamId ?? "76561198000000000",
        name: "Demo Player",
        message: text,
        sentAt: Math.floor(Date.now() / 1000),
      });
    }
    return ok;
  }

  // ── Devices / storage ────────────────────────────────────────────────
  if (path === "/devices") return { devices: demoDevices } as T;
  if (path === "/devices/switch-states") {
    const states: Record<string, boolean | null> = {};
    for (const device of demoDevices) {
      if (device.entityType === "smart_switch") {
        states[device.id] = demoSwitchStates[device.id] ?? false;
      }
    }
    return { states } as T;
  }

  const toggleMatch = path.match(/^\/devices\/([^/]+)\/toggle$/);
  if (toggleMatch && method === "POST") {
    const id = toggleMatch[1];
    const action = body.action as string;
    const current = demoSwitchStates[id] ?? false;
    if (action === "toggle") demoSwitchStates[id] = !current;
    else demoSwitchStates[id] = action === "on";
    return { ok: true, value: demoSwitchStates[id] } as T;
  }

  const patchMatch = path.match(/^\/devices\/([^/]+)$/);
  if (patchMatch && method === "PATCH") {
    const monitor = demoMonitors.find((m) => m.id === patchMatch[1]);
    if (monitor) {
      if (typeof body.displayName === "string") monitor.displayName = body.displayName;
      if (body.icon === null || typeof body.icon === "string") monitor.icon = body.icon;
    }
    const device = demoDevices.find((d) => d.id === patchMatch[1]);
    if (device && typeof body.displayName === "string") {
      device.displayName = body.displayName;
    }
    return ok;
  }

  if (path === "/devices/switch-group" && method === "POST") return ok;

  if (path === "/storage") return { monitors: demoMonitors.map(enrichDemoMonitor) } as T;
  if (path === "/storage/container-icons") {
    return { catalog: STORAGE_CONTAINER_ICON_CATALOG } as T;
  }
  if (path.startsWith("/storage/search")) {
    return { monitors: demoMonitors.map(enrichDemoMonitor) } as T;
  }
  if (path.startsWith("/storage/items/search")) {
    const params = new URL(`http://local${path}`).searchParams;
    const q = params.get("q") ?? "";
    const monitorResults = demoMonitors.map((monitor) => {
      const info = monitor.id === "dev-5" ? demoBunkerStorage : demoStorageContents;
      const parsed = parseStorageEntityInfo(info);
      return {
        id: monitor.id,
        name: monitor.displayName ?? monitor.name,
        entityId: monitor.entityId,
        items: parsed.items,
      };
    });
    return {
      query: q.trim(),
      matches: aggregateStorageItemSearch(monitorResults, q),
      failed: [],
    } as T;
  }

  const infoMatch = path.match(/^\/devices\/([^/]+)\/info$/);
  if (infoMatch) {
    const info = infoMatch[1] === "dev-5" ? demoBunkerStorage : demoStorageContents;
    return {
      info,
      recycle: { scrap: 42, extras: { "metal.refined": 8 } },
    } as T;
  }

  if (path === "/audit") return { events: demoAuditEvents } as T;

  // ── Automations / library (prefix catch-alls) ─────────────────────────
  if (path === "/automation-settings") {
    if (method === "GET") {
      return { automationBase: { ...DEFAULT_AUTOMATION_BASE_SETTINGS }, pins: [] } as T;
    }
    if (method === "PATCH") {
      return {
        automationBase: {
          ...DEFAULT_AUTOMATION_BASE_SETTINGS,
          ...(body as { automationBase?: Record<string, unknown> }).automationBase,
        },
      } as T;
    }
  }

  if (
    path.startsWith("/automation-") ||
    path.startsWith("/switch-groups") ||
    path.startsWith("/device-library")
  ) {
    if (method === "GET") return { rules: [], templates: [], groups: [], cameras: [] } as T;
    if (method === "POST") return { ok: true, id: "demo-id" } as T;
    return ok;
  }

  throw new Error(`Demo mode: unhandled API path ${method} ${path}`);
}

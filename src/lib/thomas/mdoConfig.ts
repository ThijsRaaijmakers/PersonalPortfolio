export type CoreMemberId = 'manuel' | 'mary' | 'anouk' | 'jesse';

export type VoteOptionId = 'A' | 'B' | 'C' | 'D';

export type MdoPhase =
  | 'idle'
  | 'lobby'
  | 'round1_voting'
  | 'round1_results'
  | 'round2_voting'
  | 'round2_results'
  | 'signing'
  | 'completed';

export interface MdoMemberProfile {
  memberId: string;
  isCore: boolean;
  shortName: string;
  fullName: string;
  title: string;
  shortTitle: string;
  bigCode: string;
  avatarUrl: string;
  initials: string;
  joinedAt?: number;
}

/**
 * Geeft aangemelde MDO-deelnemers deterministisch terug op volgorde van binnenkomst (`joinedAt`).
 */
export function getOrderedParticipants(
  participantsMap: Record<string, MdoMemberProfile>
): MdoMemberProfile[] {
  return Object.values(participantsMap).sort((a, b) => {
    const ta = typeof a.joinedAt === 'number' ? a.joinedAt : Number.MAX_SAFE_INTEGER;
    const tb = typeof b.joinedAt === 'number' ? b.joinedAt : Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.memberId.localeCompare(b.memberId);
  });
}

export interface MdoRoundOption {
  id: VoteOptionId;
  label: string;
}

export interface MdoRoundDefinition {
  round: 1 | 2;
  code: string;
  title: string;
  statement: string;
  options: MdoRoundOption[];
  defaultSummary: string;
}

export const CORE_MDO_MEMBERS: Array<MdoMemberProfile & { id: CoreMemberId; aliases: string[] }> = [
  {
    id: 'manuel',
    memberId: 'manuel',
    isCore: true,
    shortName: 'Manuel',
    fullName: 'Dhr. M. (Manuel) Raaijmakers',
    aliases: ['manuel', 'manus'],
    title: 'Senior Adviseur Risicotaxatie & Fiscale Zorgschade',
    shortTitle: 'Risicotaxatie & Fiscale Zorg',
    bigCode: 'BIG-990148201',
    avatarUrl: '/assets/mdo/manuel.jpg',
    initials: 'MR',
  },
  {
    id: 'mary',
    memberId: 'mary',
    isCore: true,
    shortName: 'Mary',
    fullName: 'Mevr. M. (Mary) Raaijmakers',
    aliases: ['mary', 'marie', 'smoeke'],
    title: 'Hoofd Mantelzorg & Emotionele Kwaliteitsbewaking',
    shortTitle: 'Mantelzorg & Kwaliteitszorg',
    bigCode: 'BIG-990273914',
    avatarUrl: '/assets/mdo/mary.jpg',
    initials: 'MR',
  },
  {
    id: 'anouk',
    memberId: 'anouk',
    isCore: true,
    shortName: 'Anouk',
    fullName: 'Mevr. A. (Anouk) Raaijmakers',
    aliases: ['anouk'],
    title: 'Hoofdreferent & 24/7 Dagelijks Observator',
    shortTitle: 'Hoofdreferent & Observator',
    bigCode: 'BIG-990512809',
    avatarUrl: '/assets/mdo/anouk.jpg',
    initials: 'AR',
  },
  {
    id: 'jesse',
    memberId: 'jesse',
    isCore: true,
    shortName: 'Jesse',
    fullName: 'Dhr. Jesse',
    aliases: ['jesse'],
    title: 'Klinisch Consulent Speciaalbier-Dosering & Hoptherapie',
    shortTitle: 'Consulent Speciaalbier & Hop',
    bigCode: 'BIG-990684122',
    avatarUrl: '/assets/mdo/jesse.jpg',
    initials: 'DJ',
  },
];

export const MDO_ROUNDS: Record<1 | 2, MdoRoundDefinition> = {
  1: {
    round: 1,
    code: 'MDO-RONDE 1/2 • DIAGNOSTIEK',
    title: 'Ronde 1 — Klinische Oorzaakanalyse',
    statement:
      'Patiënt Dhr. T. Sterckx vertoonde een stresspiek van 148 BPM en een gecorrigeerde schoonfamilie-score van 3,5. Wat is volgens het behandelteam de werkelijke oorzaak van deze acute ontregeling?',
    options: [
      { id: 'A', label: 'Chronische onderdosering aan speciaalbier' },
      { id: 'B', label: 'Traumatische angst om vanavond wederom kruidenpotjes te ontvangen' },
      { id: 'C', label: 'Structurele overbelasting door 24/7 samenleven met Mevr. A. Raaijmakers' },
      { id: 'D', label: 'Vergevorderd onvermogen om normaal te functioneren bij deze schoonfamilie' },
    ],
    defaultSummary: 'Chronische onderdosering aan speciaalbier & kruidenpotjes-angst',
  },
  2: {
    round: 2,
    code: 'MDO-RONDE 2/2 • INTERVENTIEBELEID',
    title: 'Ronde 2 — Risicotaxatie & Spoedinterventie',
    statement:
      'Na het aanhoren van zijn mondelinge bekentenis (‘ik heb dringend hulp nodig’): welke noodmaatregel acht de commissie voor de rest van deze kerstavond het meest verantwoord?',
    options: [
      { id: 'A', label: 'Directe toediening van vloeibare verdoving (minimaal twee speciaalbier)' },
      { id: 'B', label: 'Verplichte confrontatietherapie aan tafel — risico op familieruzie aanvaard' },
      { id: 'C', label: 'Tijdelijke afzondering in de keuken met één los potje paprikapoeder' },
      { id: 'D', label: 'Onmiddellijke opname' },
    ],
    defaultSummary: 'Directe vloeibare verdoving & verplichte confrontatietherapie aan tafel',
  },
};

export const REGIE_PRESET_ALERTS: Array<{
  label: string;
  message: string;
  severity: 'info' | 'warning' | 'urgent';
}> = [
  {
    label: '1. Nerveuze houding',
    message: 'Patiënt kijkt opvallend nerveus. Gelieve houding te corrigeren.',
    severity: 'info',
  },
  {
    label: '2. Plaatsvervangende zorg',
    message: 'Schoonfamilie vertoont zichtbare tekenen van plaatsvervangende zorg.',
    severity: 'info',
  },
  {
    label: '3. Ontwijkend gelach',
    message: 'Waarschuwing: verhoogd risico op ontwijkend gelach gedetecteerd.',
    severity: 'warning',
  },
  {
    label: '4. Houd toestel stil',
    message: 'Protocol: houd het toestel stil tijdens klinische observatie.',
    severity: 'urgent',
  },
];

export type IdentityResolution =
  | { kind: 'blocked_thomas'; message: string }
  | { kind: 'blocked_thijs'; message: string }
  | { kind: 'empty'; message: string }
  | { kind: 'allowed'; profile: MdoMemberProfile };

function normalizeNameToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, ' ');
}

export function resolveMdoIdentity(rawInput: string): IdentityResolution {
  const cleaned = rawInput.trim();
  const norm = normalizeNameToken(cleaned);

  if (!norm) {
    return {
      kind: 'empty',
      message: 'Voer uw voornaam in om toegang te krijgen tot het behandeloverleg.',
    };
  }

  const firstWord = norm.split(' ')[0] ?? '';

  if (norm === 'thomas' || norm === 'thomas sterckx' || firstWord === 'thomas') {
    return {
      kind: 'blocked_thomas',
      message:
        'TOEGANG GEWEIGERD (Art. 4 Wvggz): Patiënten zijn wettelijk uitgesloten van stemming over hun eigen opname.',
    };
  }

  if (norm === 'thijs' || norm === 'thijs raaijmakers' || firstWord === 'thijs') {
    return {
      kind: 'blocked_thijs',
      message:
        'Hoofdbehandelaar T. Raaijmakers dient aan te melden via de Centrale Regiekamer.',
    };
  }

  for (const core of CORE_MDO_MEMBERS) {
    if (core.aliases.includes(norm) || core.aliases.includes(firstWord)) {
      return {
        kind: 'allowed',
        profile: {
          memberId: core.memberId,
          isCore: true,
          shortName: core.shortName,
          fullName: core.fullName,
          title: core.title,
          shortTitle: core.shortTitle,
          bigCode: core.bigCode,
          avatarUrl: core.avatarUrl,
          initials: core.initials,
        },
      };
    }
  }

  // Onbekende naam -> Gast-Specialist Familiezaken (Ad Hoc)
  const prettyName = cleaned
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
  const initials = prettyName
    .split(/\s+/)
    .map((p) => p.charAt(0).toUpperCase())
    .slice(0, 2)
    .join('') || 'GS';
  const slug = norm.replace(/\s+/g, '_').slice(0, 20);

  return {
    kind: 'allowed',
    profile: {
      memberId: `guest_${slug}`,
      isCore: false,
      shortName: prettyName,
      fullName: prettyName,
      title: 'Gast-Specialist Familiezaken (Ad Hoc)',
      shortTitle: 'Gast-Specialist Familiezaken',
      bigCode: 'BIG-990999001',
      avatarUrl: '',
      initials,
    },
  };
}

/**
 * Genereert een steriele klinische dokterssilhouet-SVG met initialen in GGZ-petrol (#00666F)
 * als gegarandeerde onerror-fallback zolang de echte doktersfoto's nog niet geplaatst zijn.
 */
export function buildDoctorFallbackDataUrl(initials: string, muted = false): string {
  const safeInit = (initials || 'MD').replace(/[^A-Z0-9]/gi, '').slice(0, 3).toUpperCase();
  const bg = muted ? '#E8EEF2' : '#E4F1F2';
  const coat = muted ? '#94A3B8' : '#00666F';
  const head = muted ? '#64748B' : '#102A43';
  const badgeBg = muted ? '#CBD5E1' : '#FFFFFF';
  const badgeText = muted ? '#475569' : '#00666F';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" fill="none">
    <rect width="160" height="160" fill="${bg}"/>
    <circle cx="80" cy="54" r="24" fill="${head}" fill-opacity="0.88"/>
    <path d="M28 152C28 117 50 96 80 96C110 96 132 117 132 152" fill="${coat}"/>
    <path d="M65 98L80 126L95 98" fill="#FFFFFF" fill-opacity="0.9"/>
    <path d="M62 104C62 120 68 128 80 128C92 128 98 120 98 104" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round"/>
    <rect x="108" y="12" width="40" height="24" rx="4" fill="${badgeBg}" stroke="${coat}" stroke-width="1.5"/>
    <text x="128" y="28" text-anchor="middle" font-family="monospace" font-weight="700" font-size="12" fill="${badgeText}">${safeInit}</text>
  </svg>`;

  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export interface RoundTallyItem {
  id: VoteOptionId;
  label: string;
  count: number;
  pct: number;
  isWinner: boolean;
}

export interface RoundTallySummary {
  totalVotes: number;
  items: RoundTallyItem[];
  winningLabel: string;
}

export function computeRoundTally(
  votesMap: Record<string, VoteOptionId>,
  round: 1 | 2
): RoundTallySummary {
  const def = MDO_ROUNDS[round];
  const counts: Record<VoteOptionId, number> = { A: 0, B: 0, C: 0, D: 0 };
  let totalVotes = 0;

  for (const choice of Object.values(votesMap)) {
    if (choice in counts) {
      counts[choice] += 1;
      totalVotes += 1;
    }
  }

  let maxCount = 0;
  for (const opt of def.options) {
    if (counts[opt.id] > maxCount) {
      maxCount = counts[opt.id];
    }
  }

  const items: RoundTallyItem[] = def.options.map((opt) => {
    const count = counts[opt.id];
    const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
    const isWinner = totalVotes > 0 && count === maxCount && maxCount > 0;
    return {
      id: opt.id,
      label: opt.label,
      count,
      pct,
      isWinner,
    };
  });

  const winners = items.filter((i) => i.isWinner);
  const winningLabel =
    winners.length > 0 ? winners.map((w) => w.label).join(' / ') : def.defaultSummary;

  return {
    totalVotes,
    items,
    winningLabel,
  };
}

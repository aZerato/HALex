import { useEffect, useState } from "react";
import { api, type AthleteRow, type ConnectionRow, type ConnectorInfo } from "../api.js";
import { Btn, Field, Modal, Panel, Section, Spinner, inputClass } from "../ui.js";
import { fmtDateTime, useLang, useT } from "../i18n";

type AvailableAccount = {
  id: string;
  external_name: string;
  source: string;
  connection_id: string;
  connection_label: string;
};
/**
 * Compte plateforme lié à l'athlète (nom du compte + statut de vérification :
 * `last_check_ok` — 1 = « le compte fonctionne toujours » (present),
 * 0 = compte plus présent côté plateforme, null = jamais vérifié).
 */
type LinkedAccount = {
  source: string;
  name: string;
  id: string;
  link_id: string;
  /** Connexion d'origine — pour purger une connexion Garmin (cascade). */
  connection_id: string;
  last_check_at: number | null;
  last_check_ok: number | null;
  /**
   * Révocation auto-service (Garmin SSO) : l'athlète a révoqué l'accès à SON
   * compte Garmin (`/garmin-revoke/<code>`). La connexion PERSISTE (le compte
   * reste visible) mais le `refresh_token` est jeté au repos → plus aucune
   * donnée ne transite. Affiché ROUGE « Révoqué » (prioritaire sur l'état de
   * vérification).
   */
  revoked: number; // 1 = révoqué, 0 = non
};
type FilterMode = "all" | "linked" | "unlinked";
type SourceFilter = "all" | "nolio" | "trainheroic" | "garmin";
type CountFilter = "any" | "1" | "2" | "3+";

/**
 * Liste locale des mots-codes du pseudo IA. Le pseudo est auto-rempli au format
 * `initiales_motcode` (ex. `jpc_faucon`) : initiales TRÈS simplifiées du nom
 * réel (1ʳᵉ lettre de chaque partie, max 3) + un mot de cette liste —
 * déterministe pour un même nom (stable à la réouverture). Le champ reste
 * entièrement modifiable, et le pseudo reste opaque : il ne restitue pas le
 * nom réel pour l'IA.
 */
const CODE_NAMES = [
  "aigle", "azur", "belette", "braise", "cerf", "douve", "echo", "faucon",
  "frelon", "grive", "hibou", "heron", "jaspe", "lynx", "loup", "martre",
  "nacre", "ocre", "perce", "quille", "ronce", "sable", "tamarin", "vautour",
];

/** Suggestion de pseudo IA à partir du nom réel (déterministe). */
function suggestAlias(name: string): string {
  const clean = name.trim();
  const initials = clean
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((p) => p.charAt(0))
    .join("")
    .toLowerCase();
  let h = 0;
  for (const ch of clean) h = (h * 31 + ch.charCodeAt(0)) % 265421;
  return `${initials}_${CODE_NAMES[h % CODE_NAMES.length]}`;
}

/**
 * Pastille de vérification d'un compte lié (« le compte fonctionne-t-il
 * toujours ? »). Le statut est initialisé D'OFFICE à la liaison (le compte
 * vient de la liste découverte, donc présent : zéro appel réseau) et
 * rafraîchi à chaque « Vérifier maintenant » (la passe unique = le sync :
 * présent dans la liste fraîche = 1, absent = 0).
 * États : verte « Compte OK » / rouge « Compte absent » / grise « Non vérifié ».
 */
function AccountCheck({ acc }: { acc: LinkedAccount }) {
  const t = useT();
  const lang = useLang();
  // Révocation auto-service PRIORITAIRE : l'athlète a révoqué l'accès à SON
  // compte Garmin — la connexion persiste mais le refresh_token est jeté
  // au repos (plus aucune donnée ne transite). ROUGE, comme « absent ».
  const revoked = acc.revoked === 1;
  const state = revoked
    ? "revoked"
    : acc.last_check_ok === 1 ? "ok" : acc.last_check_ok === 0 ? "absent" : "none";
  const dot = state === "ok" ? "bg-exposed" : state === "absent" || state === "revoked" ? "bg-signal" : "bg-ink-600";
  const label =
    state === "ok"
      ? t("ath.checkOk")
      : state === "absent"
        ? t("ath.checkAbsent")
        : state === "revoked"
          ? t("ath.checkRevoked")
          : t("ath.checkNone");
  const color = state === "ok" ? "text-exposed" : state === "absent" || state === "revoked" ? "text-signal" : "text-paper-faint";
  const title = revoked
    ? t("ath.checkRevokedNote")
    : acc.last_check_at
      ? t("common.lastCheck", { when: fmtDateTime(acc.last_check_at, lang) })
      : t("common.neverChecked");
  return (
    <span title={title} className={"font-mono text-[10px] tracking-[0.15em] uppercase " + color}>
      <span className={"inline-block h-2 w-2 rounded-full mr-1 align-middle " + dot} aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Écran 2 — Référentiel des athlètes & liaison de comptes.
 *
 * 1) En premier : les comptes découverts dans les plateformes mais NON liés
 *    à un ATH-XXX (c'est la porte d'entrée « lier une personne trouvée »).
 * 2) Le référentiel avec filtres : lié / non lié, plateforme, nombre de
 *    plateformes liées (1, 2, 3+).
 * Nom réel uniquement dans cette UI privée ; code opaque ATH-XXX généré.
 */
export function Athletes({ onOpenPrivacy }: { onOpenPrivacy: (athleteId: string) => void }) {
  const t = useT();
  const [athletes, setAthletes] = useState<AthleteRow[]>([]);
  const [available, setAvailable] = useState<AvailableAccount[]>([]);
  const [error, setError] = useState("");
  const [syncBusy, setSyncBusy] = useState(false);

  // Garmin — DEUX modes d'authentification, EXCLUSIFS par athlète (pas les
  // deux) : « clé API » (lecture seule, 1 clé = 1 compte) OU « SSO » (e-mail
  // + mot de passe, lecture + écriture). La connexion se crée directement sur
  // la fiche (pas d'écran Connexions générique) et le compte unique est lié en
  // une même opération. Le bouton d'un mode est masqué dès que l'athlète a
  // un lien Garmin (l'un ou l'autre) — 1 mode par athlète.
  const [garmin, setGarmin] = useState<AthleteRow | null>(null);
  const [garminMode, setGarminMode] = useState<"key" | "sso">("key");
  const [garminKey, setGarminKey] = useState("");
  const [garminUser, setGarminUser] = useState("");
  const [garminPass, setGarminPass] = useState("");
  const [garminBusy, setGarminBusy] = useState(false);
  // Brouillon Garmin actif (clé HALEX_MOCK_GARMIN) : le formulaire est
  // pré-rempli `mock://garmin` (aucun réseau, 1 compte `self`).
  const [garminMock, setGarminMock] = useState(false);

  // Garmin SSO — LIEN TEMPORAIRE (mode « sans mot de passe ») : le coach
  // génère un code à usage unique, l'athlète ouvre /garmin-link/<code> (sans
  // session) et y saisit SON e-mail + mot de passe Garmin ; HALex ne
  // conserve que le jeton de session (refresh_token chiffré) — ni mdp ni
  // e-mail. Même XOR que les deux boutons Garmin : caché dès que la fiche a
  // un lien Garmin.
  const [invite, setInvite] = useState<AthleteRow | null>(null);
  const [inviteUrl, setInviteUrl] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteNote, setInviteNote] = useState("");
  const [inviteCopied, setInviteCopied] = useState(false);

  // Garmin SSO — lien de RÉVOCATION (auto-service) : le coach génère un code
  // par connexion vivante, l'athlète l'ouvre SANS session et révoque l'accès
  // à SON compte Garmin (refresh_token jeté au repos, compte ROUGE dans l'UI,
  // plus aucune donnée ne transite). Le coach COPIE l'URL et l'envoie.
  const [revoke, setRevoke] = useState<AthleteRow | null>(null);
  const [revokeUrl, setRevokeUrl] = useState("");
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeCopied, setRevokeCopied] = useState(false);

  // filtres du référentiel
  const [mode, setMode] = useState<FilterMode>("all");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [countFilter, setCountFilter] = useState<CountFilter>("any");

  // liaison d'un compte découvert
  const [linking, setLinking] = useState<AvailableAccount | null>(null);
  const [targetAthlete, setTargetAthlete] = useState("");
  const [newRealName, setNewRealName] = useState("");
  const [newAlias, setNewAlias] = useState("");
  const [pending, setPending] = useState<Record<string, string>>({});

  // suppression d'une fiche (locale HALex uniquement — aucune écriture plateforme)
  const [confirmDelete, setConfirmDelete] = useState<AthleteRow | null>(null);
  // délier un compte d'une fiche (local : la source sort du pare-feu pour cet athlète)
  const [confirmUnlink, setConfirmUnlink] = useState<{ athlete: AthleteRow; acc: LinkedAccount } | null>(null);
  // Supprimer une connexion Garmin (clé API OU SSO) : purge les identifiants
  // chiffrés + le compte + la liaison de la fiche (cascade SQLite).
  const [confirmDeleteConn, setConfirmDeleteConn] = useState<{ connectionId: string; label: string } | null>(null);
  // Plans QuickCoach — listing des plans du client + suppression (ÉCRITURE
  // destructive, API privée). La validation : le coach LISTE les plans, en
  // CHOISIT un, et TAPER LE TITRE EXACT dans la modale (l'API exige title +
  // confirmTitle IDENTIQUES + un seul match — sinon RIEN n'est supprimé).
  const [qcPlans, setQcPlans] = useState<{ athleteId: string; alias: string; plans: { planId: string; title: string }[] } | null>(null);
  const [qcPlansBusy, setQcPlansBusy] = useState(false);
  const [qcDelete, setQcDelete] = useState<{ planId: string; title: string } | null>(null);
  const [qcDeleteConfirm, setQcDeleteConfirm] = useState("");
  // Créer une fiche VIDE (pseudo, sans aucun compte lié) — porte d'entrée
  // « personne sans compte plateforme pour l'instant ».
  const [newBlank, setNewBlank] = useState(false);
  const [blankReal, setBlankReal] = useState("");
  const [blankAlias, setBlankAlias] = useState("");

  async function refresh() {
    const [rows, avail, cat] = await Promise.all([
      api.get<AthleteRow[]>("/api/v1/athletes"),
      api.get<AvailableAccount[]>("/api/v1/links/available"),
      api.get<ConnectorInfo[]>("/api/v1/connectors"),
    ]);
    setAthletes(rows);
    setAvailable(avail);
    setGarminMock(cat.find((c) => c.id === "garmin")?.mockActive === true);
  }

  useEffect(() => {
    void refresh().catch((e) => setError((e as Error).message));
  }, []);

  async function openLinking(acc: AvailableAccount) {
    setLinking(acc);
    setTargetAthlete("");
    const name = defaultRealName(acc);
    setNewRealName(name);
    setNewAlias(uniqueAlias(suggestAlias(name)));
  }

  async function doLink() {
    if (!linking) return;
    const accountId = linking.id;
    try {
      let target: { id: string } | null = null;
      if (targetAthlete === "__new__") {
        if (!newRealName || !newAlias) throw new Error(t("ath.errNameAlias"));
        if (athletes.some((a) => a.alias.toLowerCase() === newAlias.trim().toLowerCase())) {
          throw new Error(t("ath.errAliasTaken"));
        }
        const created = await api.post<{ id: string }>("/api/v1/athletes", { real_name: newRealName, alias: newAlias });
        target = { id: created.id };
      } else if (targetAthlete) {
        target = { id: targetAthlete };
      }
      if (!target) throw new Error(t("ath.errNoTarget"));
      setPending((p) => ({ ...p, [accountId]: "…" }));
      await api.post(`/api/v1/athletes/${target.id}/links`, { source: linking.source, platform_account_id: accountId });
      setLinking(null);
      setTargetAthlete("");
      setNewRealName("");
      setNewAlias("");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending((p) => {
        const n = { ...p };
        delete n[accountId];
        return n;
      });
    }
  }

  /**
   * Valeur par défaut du « Nom réel » : le nom que la plateforme renvoie
   * pour le compte découvert, sans les décorations d'affichage que le
   * connecteur y appose (« (compte personnel) » / « (API fermée) ») — la
   * fiche stocke le vrai nom de la personne (le champ reste éditiable).
   */
  const defaultRealName = (acc: AvailableAccount) =>
    acc.external_name.replace(/\s*\((compte personnel|API fermée)\)\s*$/, "");

  /**
   * Rend l'alias proposé UNIQUE dans le référentiel (insensible à la casse) :
   * si le mot-code est déjà pris, on ajoute `_2`, `_3`, … jusqu'à une case
   * libre. La vérité finale est à l'API (refus `409`).
   */
  function uniqueAlias(base: string): string {
    const taken = new Set(athletes.map((a) => a.alias.toLowerCase()));
    let cand = base;
    let n = 2;
    while (taken.has(cand.toLowerCase())) {
      cand = `${base}_${n}`;
      n += 1;
      if (n > 99) break;
    }
    return cand;
  }

  /**
   * LE SEUL verbe de vérification (plus de bouton « Tester » ni « Vérifier »
   * par compte) : la passe unique par connexion = credentials + découverte +
   * rafraîchissement du statut des comptes liés (présence dans la liste
   * fraîche). C'est ici qu'on découvre les comptes à rattacher.
   */
  async function syncAll() {
    setSyncBusy(true);
    setError("");
    try {
      const conns = await api.get<ConnectionRow[]>("/api/v1/connections");
      if (conns.length === 0) {
        setError(t("ath.errNoConn"));
        return;
      }
      for (const c of conns) {
        const r = await api.post<{ ok?: boolean; error?: string; source: string }>(
          `/api/v1/connections/${c.id}/sync`,
          {},
        );
        if (r.ok === false) {
          throw new Error(t("ath.errSync", { source: c.source, error: r.error ?? t("ath.errSyncFail") }));
        }
      }
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSyncBusy(false);
    }
  }

  const linkedOf = (a: AthleteRow) => JSON.parse(a.linked || "[]") as { source: string }[];
  const accountsOf = (a: AthleteRow) => JSON.parse(a.linked_accounts || "[]") as LinkedAccount[];

  async function doDelete() {
    if (!confirmDelete) return;
    const id = confirmDelete.id;
    setConfirmDelete(null);
    try {
      // Suppression LOCALE HALex : la fiche ATH-XXX + ses liaisons (cascade).
      // Aucune écriture vers Nolio / TrainHeroic : les données de la plateforme
      // restent intacts.
      await api.del(`/api/v1/athletes/${id}`);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  /**
   * Délier un compte d'une fiche : retire la LIAISON (local HALex uniquement) —
   * la source sort immédiatement de l'aperçu « Ce que voit l'IA » et des
   * lectures MCP de cet athlète. Aucune écriture plateforme ; le compte
   * réapparaît dans la liste « non liés » et reste rattachable.
   */
  async function doUnlink() {
    if (!confirmUnlink) return;
    const { athlete, acc } = confirmUnlink;
    setConfirmUnlink(null);
    setError("");
    try {
      await api.del(`/api/v1/athletes/${athlete.id}/links/${acc.link_id}`);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  /**
   * Supprimer une connexion Garmin (clé API OU SSO) : purge les identifiants
   * chiffrés + le compte + la liaison de la fiche (cascade SQLite) — local
   * HALex uniquement, aucune écriture plateforme. Pour re-suivre cette
   * personne, il faudra ressaisir la connexion sur sa fiche.
   */
  async function doDeleteConn() {
    if (!confirmDeleteConn) return;
    const connId = confirmDeleteConn.connectionId;
    setConfirmDeleteConn(null);
    setError("");
    try {
      await api.del(`/api/v1/connections/${connId}`);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  /**
   * LISTE les plans QuickCoach du client (lecture) — le listing tel que
   * vu dans l'app (titres). Le coach en CHOISIT un, puis valide la
   * suppression en TAPANT LE TITRE EXACT : l'API re-vérifie (titre +
   * confirmation IDENTIQUES + un seul match exact — sinon RIEN n'est
   * supprimé).
   */
  async function openQcPlans(a: AthleteRow) {
    setQcPlans({ athleteId: a.id, alias: a.alias, plans: [] });
    setQcPlansBusy(true);
    setError("");
    try {
      const out = await api.get<{ alias: string; plans: { planId: string; title: string }[] }>(
        `/api/v1/athletes/${a.id}/quickcoach/plans`,
      );
      setQcPlans({ athleteId: a.id, alias: a.alias, plans: out.plans });
    } catch (e) {
      setQcPlans(null);
      setError((e as Error).message);
    } finally {
      setQcPlansBusy(false);
    }
  }

  /**
   * SUPPRIME le plan QuickCoach choisi (ÉCRITURE destructive). Le titre
   * saisi EST la validation : `title` (le vrai titre du plan, issu du
   * listing) + `confirmTitle` (ce que le coach a tapé) — l'API refuse au
   * moindre écart (un seul match exact). Le listing est rafraîchi après.
   */
  async function doDeleteQcPlan() {
    if (!qcDelete || !qcPlans) return;
    const title = qcDelete.title;
    const athleteId = qcPlans.athleteId;
    const alias = qcPlans.alias;
    const confirm = qcDeleteConfirm;
    setQcDelete(null);
    setQcDeleteConfirm("");
    setError("");
    try {
      await api.post<{ ok: boolean }>(
        `/api/v1/athletes/${athleteId}/quickcoach/plans/delete`,
        { title, confirmTitle: confirm },
      );
      const out = await api.get<{ alias: string; plans: { planId: string; title: string }[] }>(
        `/api/v1/athletes/${athleteId}/quickcoach/plans`,
      );
      setQcPlans({ athleteId, alias, plans: out.plans });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  /**
   * Ouvre la modale « nouvelle fiche vide » : crée un ATH-XXX sans aucun
   * compte lié (le coach rattache les comptes plus tard).
   */
  function openNewBlank() {
    setBlankReal("");
    setBlankAlias("");
    setNewBlank(true);
  }

  /**
   * Créer la fiche vide : `POST /athletes` (nom réel + pseudo unique). Le
   * code opaque ATH-XXX est généré côté API ; la fiche apparaît en
   * « Non liés » et ses boutons de liaison s'y ajoutent.
   */
  async function doCreateBlank() {
    if (blankReal.trim() === "" || blankAlias.trim() === "") {
      setError(t("ath.errBlank"));
      return;
    }
    try {
      await api.post("/api/v1/athletes", { real_name: blankReal.trim(), alias: blankAlias.trim() });
      setNewBlank(false);
      setBlankReal("");
      setBlankAlias("");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  /**
   * Ouvre la modale de connexion Garmin de la fiche, en le MODE choisi
   * (clé API OU SSO — le bouton cliqué le fixe). En brouillon, le
   * formulaire est pré-rempli (`mock` / `mock://garmin`, fausse API en
   * mémoire, 1 compte `self`).
   */
  function openGarmin(a: AthleteRow, mode: "key" | "sso") {
    setGarmin(a);
    setGarminMode(mode);
    setGarminKey(mode === "key" ? (garminMock ? "mock" : "") : "");
    setGarminUser(mode === "sso" ? (garminMock ? "mock" : "") : "");
    setGarminPass(mode === "sso" ? (garminMock ? "mock" : "") : "");
  }

  /**
   * Une étape : créer la connexion Garmin → vérification d'office (échange
   * de token / login SSO = la passe unique) → liaison du compte unique à la
   * fiche. En SSO, le serveur JETTE l'e-mail + le mdp après la vérification
   * (seul le refresh_token persiste, chiffré — identique au mode lien
   * temporaire). En échec de vérification, la connexion orpheline (aucun
   * compte à rattacher) est supprimée.
   */
  async function doAddGarmin() {
    const a = garmin;
    if (!a) return;
    setGarminBusy(true);
    setError("");
    try {
      // Pas de `base_url` : l'URL de référence du mode (défaut).
      const credentials =
        garminMode === "key"
          ? { api_key: garminKey.trim() }
          : { username: garminUser.trim(), password: garminPass };
      const r = await api.post<{ id: string; check: { ok: boolean; accounts?: number; error?: string } }>(
        "/api/v1/connections",
        {
          source: "garmin",
          label: t("ath.garminLabel", { alias: a.alias }),
          credentials,
        },
      );
      if (r.check.ok !== true) {
        await api.del(`/api/v1/connections/${r.id}`);
        throw new Error(t("ath.errRefused", { error: r.check.error ?? t("ath.errRefusedDefault") }));
      }
      const accs = await api.get<{ id: string; label: string }[]>(`/api/v1/connections/${r.id}/accounts`);
      if (accs.length === 0) throw new Error(t("ath.errNoAccount"));
      await api.post(`/api/v1/athletes/${a.id}/links`, { source: "garmin", platform_account_id: accs[0]!.id });
      setGarmin(null);
      setGarminKey("");
      setGarminUser("");
      setGarminPass("");
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setGarminBusy(false);
    }
  }

  /**
   * Génère le lien temporaire Garmin SSO (`POST /athletes/:id/garmin-invite`)
   * : le code est à usage unique (30 min), l'athlète l'ouvre SANS session
   * HALex et y saisit SON e-mail + mot de passe Garmin. Le serveur fait le
   * flux SSO d'office puis JETTE l'e-mail + le mdp (seul le refresh_token
   * persiste). Le coach COPIE l'URL et l'envoie à l'athlète.
   */
  async function openGarminInvite(a: AthleteRow) {
    setInvite(a);
    setInviteUrl("");
    setInviteNote("");
    setInviteCopied(false);
    setInviteBusy(true);
    setError("");
    try {
      const r = await api.post<{ code: string; url: string; expiresAt: number }>(`/api/v1/athletes/${a.id}/garmin-invite`, {});
      // Le serveur renvoie le CHEMIN `/garmin-link/<code>` : il est « à la
      // racine » derrière Caddy (qui retire /halex sans qu'il le voie), donc
      // c'est l'UI qui porte le préfixe de déploiement. La résolution est
      // RELATIVE à la base de la page — la MÊME règle que les appels API
      // (`api.ts` : chemin sans `/` initial) : un chemin root-relative
      // (avec le `/` initial) mènerait à l'ORIGINE et ferait perdre /halex.
      // `…/halex/garmin-link/<code>` en déployé derrière Caddy,
      // `…/garmin-link/<code>` en LAN direct à la racine.
      setInviteUrl(new URL(r.url.replace(/^\//, ""), document.baseURI).href);
    } catch (e) {
      setError((e as Error).message);
      setInvite(null);
    } finally {
      setInviteBusy(false);
    }
  }

  /**
   * « Vérifier » : recharge le référentiel ; si la fiche a maintenant un
   * lien Garmin, la modale se ferme (connexion aboutie côté athlète).
   */
  async function checkInviteConnected() {
    if (!invite) return;
    try {
      const rows = await api.get<AthleteRow[]>("/api/v1/athletes");
      const a = rows.find((r) => r.id === invite.id);
      const linked = a ? (JSON.parse(a.linked || "[]") as { source: string }[]) : [];
      if (linked.some((s) => s.source === "garmin")) {
        setInvite(null);
        setInviteUrl("");
        await refresh();
      } else {
        setInviteNote(t("ath.inviteWaiting"));
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function copyInviteUrl() {
    if (!inviteUrl) return;
    navigator.clipboard
      .writeText(inviteUrl)
      .then(() => setInviteCopied(true))
      .catch(() => setInviteNote(t("ath.copyFailed")));
  }

  /**
   * Génère le lien de RÉVOCATION Garmin SSO (`POST /athletes/:id/garmin-revoke`)
   * : 1 code par connexion vivante, l'athlète l'ouvre SANS session et révoque
   * l'accès à SON compte Garmin (refresh_token jeté au repos, compte ROUGE
   * dans l'UI, plus aucune donnée ne transite). Le coach COPIE l'URL et
   * l'envoie. Résolu RELATIF à la base de la page (même règle que le lien
   * temporaire : `new URL(path, document.baseURI)`).
   */
  async function openGarminRevoke(a: AthleteRow) {
    setRevoke(a);
    setRevokeUrl("");
    setRevokeCopied(false);
    setRevokeBusy(true);
    setError("");
    try {
      const r = await api.post<{ code: string; url: string }>(`/api/v1/athletes/${a.id}/garmin-revoke`, {});
      setRevokeUrl(new URL(r.url.replace(/^\//, ""), document.baseURI).href);
    } catch (e) {
      setError((e as Error).message);
      setRevoke(null);
    } finally {
      setRevokeBusy(false);
    }
  }

  function copyRevokeUrl() {
    if (!revokeUrl) return;
    navigator.clipboard
      .writeText(revokeUrl)
      .then(() => setRevokeCopied(true))
      .catch(() => {});
  }

  const filtered = athletes.filter((a) => {
    const linked = linkedOf(a);
    const n = linked.length;
    if (mode === "linked" && n === 0) return false;
    if (mode === "unlinked" && n > 0) return false;
    if (sourceFilter !== "all" && !linked.some((s) => s.source === sourceFilter)) return false;
    if (countFilter === "1" && n !== 1) return false;
    if (countFilter === "2" && n !== 2) return false;
    if (countFilter === "3+" && n < 3) return false;
    return true;
  });

  const bySource: Record<string, AvailableAccount[]> = {};
  for (const acc of available) (bySource[acc.source] ??= []).push(acc);

  return (
    <div>
      <Section index="02" title={t("nav.athletes")} subtitle={t("ath.sectionSubtitle")}>
        {/* 1) Comptes découverts, non liés — en premier */}
        <Panel className="rise rise-1 mb-4">
          <div className="flex items-center gap-3 mb-3">
            <span className="font-mono text-xs text-signal">A</span>
            <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-paper-dim">
              {t("ath.available")}
            </p>
            {available.length > 0 && (
              <span className="font-mono text-[10px] text-exposed tracking-[0.15em] uppercase">{available.length}</span>
            )}
            <div className="ml-auto">
              <Btn kind="ghost" disabled={syncBusy} onClick={() => void syncAll()}>
                {syncBusy ? t("common.verifying") : t("ath.verifyNow")}
              </Btn>
            </div>
          </div>
          {available.length === 0 ? (
            <p className="font-mono text-xs text-paper-faint">
              {t("ath.noneAvailable")}
            </p>
          ) : (
            Object.entries(bySource).map(([source, list]) => (
              <div key={source} className="mb-4 last:mb-0">
                <p className="font-mono text-[10px] tracking-[0.2em] uppercase text-signal mb-2">{source}</p>
                <ul className="grid sm:grid-cols-2 gap-x-6">
                  {list.map((acc) => {
                    const isPending = pending[acc.id] !== undefined;
                    return (
                      <li key={acc.id} className="flex items-center justify-between gap-3 mb-2">
                        <span className="font-mono text-xs text-paper-dim truncate">
                          {acc.external_name}
                          <span className="text-paper-faint"> · {acc.connection_label}</span>
                        </span>
                        {isPending ? (
                          <span className="font-mono text-[10px] text-exposed tracking-[0.15em] uppercase">{t("ath.linking")}</span>
                        ) : (
                          <div className="flex items-center gap-3">
                            {acc.source === "garmin" && (
                              <button
                                onClick={() => setConfirmDeleteConn({ connectionId: acc.connection_id, label: acc.connection_label })}
                                title={t("ath.delConnTitle1")}
                                className="font-mono text-[10px] tracking-[0.12em] uppercase text-signal/70 hover:text-signal transition-colors"
                              >
                                {t("common.delete")}
                              </button>
                            )}
                            <Btn kind="ghost" onClick={() => void openLinking(acc)}>
                              {t("ath.linkBtn")}
                            </Btn>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))
          )}
        </Panel>

        <div>
            {/* Barre de filtres */}
            <Panel>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                <FilterGroup label={t("ath.filterStatus")}>
                  <FilterTab active={mode === "all"} onClick={() => setMode("all")}>{t("ath.all")}</FilterTab>
                  <FilterTab active={mode === "linked"} onClick={() => setMode("linked")}>{t("ath.linked")}</FilterTab>
                  <FilterTab active={mode === "unlinked"} onClick={() => setMode("unlinked")}>{t("ath.unlinked")}</FilterTab>
                </FilterGroup>
                <FilterGroup label={t("ath.filterSource")}>
                  <FilterTab active={sourceFilter === "all"} onClick={() => setSourceFilter("all")}>{t("ath.allSources")}</FilterTab>
                  <FilterTab active={sourceFilter === "nolio"} onClick={() => setSourceFilter("nolio")}>Nolio</FilterTab>
                  <FilterTab active={sourceFilter === "trainheroic"} onClick={() => setSourceFilter("trainheroic")}>TrainHeroic</FilterTab>
                  <FilterTab active={sourceFilter === "garmin"} onClick={() => setSourceFilter("garmin")}>Garmin</FilterTab>
                </FilterGroup>
                <FilterGroup label={t("ath.filterCount")}>
                  <FilterTab active={countFilter === "any"} onClick={() => setCountFilter("any")}>{t("ath.allSources")}</FilterTab>
                  <FilterTab active={countFilter === "1"} onClick={() => setCountFilter("1")}>1</FilterTab>
                  <FilterTab active={countFilter === "2"} onClick={() => setCountFilter("2")}>2</FilterTab>
                  <FilterTab active={countFilter === "3+"} onClick={() => setCountFilter("3+")}>3+</FilterTab>
                </FilterGroup>
                <div className="ml-auto">
                  <Btn kind="primary" onClick={openNewBlank}>
                    {t("ath.newBlank")}
                  </Btn>
                </div>
              </div>
            </Panel>

            {filtered.length === 0 ? (
              <Panel>
                <p className="font-mono text-xs text-paper-faint py-4">{t("ath.noMatch")}</p>
              </Panel>
            ) : (
              filtered.map((a) => {
                const linked = linkedOf(a);
                const linkedAccounts = accountsOf(a);
                return (
                  <Panel key={a.id} className="rise rise-2">
                    <div className="flex items-center justify-between gap-4">
                      <div className="flex items-baseline gap-4">
                        <span className="font-display text-lg font-black tracking-tight">{a.alias}</span>
                        <span className="font-mono text-xs text-signal">{a.opaque_code}</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <button
                          onClick={() => onOpenPrivacy(a.id)}
                          title={t("ath.privacyBtnTitle")}
                          className="font-mono text-[10px] tracking-[0.12em] uppercase text-paper-dim hover:text-paper transition-colors"
                        >
                          {t("ath.privacyBtn")}
                        </button>
                        <button
                          onClick={() => setConfirmDelete(a)}
                          className="font-mono text-[10px] tracking-[0.12em] uppercase text-signal/70 hover:text-signal transition-colors"
                        >
                          {t("common.delete")}
                        </button>
                      </div>
                    </div>

                    {linkedAccounts.length === 0 ? (
                      <p className="mt-4 font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint">
                        {t("ath.noAccounts")}
                      </p>
                    ) : (
                      <div className="mt-4 space-y-2">
                        {linkedAccounts.map((acc) => (
                          <div key={acc.id} className="border hairline px-3 py-2">
                            <div className="flex items-center justify-between gap-3">
                              <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-exposed">
                                {acc.source}
                              </span>
                              <div className="flex items-center gap-3">
                                <AccountCheck acc={acc} />
                                {acc.source === "garmin" ? (
                                  <>
                                    {acc.revoked !== 1 && (
                                      <button
                                        onClick={() => void openGarminRevoke(a)}
                                        title={t("ath.revokeBtnTitle")}
                                        className="font-mono text-[10px] tracking-[0.12em] uppercase text-exposed/70 hover:text-exposed transition-colors"
                                      >
                                        {t("ath.revoke")}
                                      </button>
                                    )}
                                    <button
                                      onClick={() => setConfirmDeleteConn({ connectionId: acc.connection_id, label: acc.name })}
                                      title={t("ath.delConnTitle2")}
                                      className="font-mono text-[10px] tracking-[0.12em] uppercase text-signal/70 hover:text-signal transition-colors"
                                    >
                                      {t("common.delete")}
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    {/* Plans QuickCoach : le listing des plans
                                        du client + la suppression (ÉCRITURE
                                        destructive, API privée — le titre
                                        saisi est la validation). */}
                                    {acc.source === "quickcoach" && (
                                      <button
                                        onClick={() => void openQcPlans(a)}
                                        title={t("ath.qcPlansBtnTitle")}
                                        className="font-mono text-[10px] tracking-[0.12em] uppercase text-exposed/70 hover:text-exposed transition-colors"
                                      >
                                        {t("ath.qcPlansBtn")}
                                      </button>
                                    )}
                                    <button
                                      onClick={() => setConfirmUnlink({ athlete: a, acc })}
                                      title={t("ath.unlinkTitle", { code: a.opaque_code })}
                                      className="font-mono text-[10px] tracking-[0.12em] uppercase text-signal/70 hover:text-signal transition-colors"
                                    >
                                      {t("ath.unlink")}
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                            <p className="font-mono text-sm text-paper mt-1">{acc.name}</p>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Garmin : la connexion se saisit DROIT ici (pas
                        d'écran Connexions générique). DEUX modes EXCLUSIFS
                        (pas les deux) : clé API (lecture seule) OU SSO
                        (e-mail + mdp, lecture + écriture). Les DEUX boutons
                        disparaissent dès que la fiche a un lien Garmin
                        (1 mode par athlète — l'autre option est masquée). */}
                    {!linked.some((s) => s.source === "garmin") && (
                      <>
                        <button
                          onClick={() => openGarmin(a, "key")}
                          title={t("ath.garminKeyTitle")}
                          className="mt-2 w-full border border-dashed border-ink-600 px-3 py-2 text-left font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint hover:border-signal hover:text-signal transition-colors"
                        >
                          {t("ath.garminKey")}
                        </button>
                        <button
                          onClick={() => openGarmin(a, "sso")}
                          title={t("ath.garminSsoTitle")}
                          className="mt-2 w-full border border-dashed border-ink-600 px-3 py-2 text-left font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint hover:border-signal hover:text-signal transition-colors"
                        >
                          {t("ath.garminSso")}
                        </button>
                        <button
                          onClick={() => void openGarminInvite(a)}
                          title={t("ath.garminInviteTitle")}
                          className="mt-2 w-full border border-dashed border-ink-600 px-3 py-2 text-left font-mono text-[10px] tracking-[0.15em] uppercase text-paper-faint hover:border-signal hover:text-signal transition-colors"
                        >
                          {t("ath.garminInvite")}
                        </button>
                      </>
                    )}
                  </Panel>
                );
              })
            )}
        </div>
      </Section>

      {/* Modale de liaison d'un compte découvert */}
      {linking && (
        <Modal title={t("ath.linkTitle", { name: linking.external_name, source: linking.source })} onClose={() => setLinking(null)}>
          <p className="font-mono text-xs text-paper-dim mb-4">
            {t("ath.linkBody")} {t("ath.linkBodyLead")}
            <span className="text-signal">{t("ath.linkBodyEm", { source: linking.source })}</span>
            {t("ath.linkBodyTail")}
          </p>
          <Field label={t("ath.targetField")}>
            <select className={inputClass} value={targetAthlete} onChange={(e) => setTargetAthlete(e.target.value)}>
              <option value="">{t("ath.choose")}</option>
              {athletes.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.opaque_code} · {a.alias}
                </option>
              ))}
              <option value="__new__">{t("ath.newFromAccount")}</option>
            </select>
          </Field>
          {(() => {
            const targetRow = athletes.find((a) => a.id === targetAthlete);
            if (!targetRow) return null;
            const targetLinked = linkedOf(targetRow);
            return (
              <p className="mt-2 font-mono text-[10px] leading-relaxed text-paper-dim">
                {targetLinked.length === 0
                  ? t("ath.targetEmpty")
                  : t("ath.targetHas", { sources: targetLinked.map((s) => s.source).join(", ") }) +
                    (targetLinked.some((s) => s.source === linking.source)
                      ? t("ath.targetSame")
                      : t("ath.targetFirst"))}
              </p>
            );
          })()}
          {targetAthlete === "__new__" && (
            <div className="mt-3 space-y-3">
              <Field
                label={t("ath.realNameField")}
                hint={t("ath.realNameHint")}
              >
                <input className={inputClass} value={newRealName} onChange={(e) => setNewRealName(e.target.value)} />
              </Field>
              <Field
                label={t("ath.aliasField")}
                hint={t("ath.aliasHint")}
              >
                <input className={inputClass} value={newAlias} onChange={(e) => setNewAlias(e.target.value)} placeholder={t("ath.aliasEx")} />
              </Field>
            </div>
          )}
          <div className="mt-5 flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setLinking(null)}>{t("common.cancel")}</Btn>
            <Btn onClick={() => void doLink()} disabled={targetAthlete === ""}>
              {t("ath.linkSubmit")}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale de suppression d'une fiche du référentiel */}
      {confirmDelete && (
        <Modal title={t("ath.delTitle")} onClose={() => setConfirmDelete(null)}>
          <p className="font-mono text-xs text-paper-dim mb-3">
            {t("ath.delBody", { alias: confirmDelete.alias, code: confirmDelete.opaque_code })}
          </p>
          <p className="text-signal font-mono text-xs leading-relaxed mb-5">
            {t("ath.delWarn1")} <span className="text-paper">{t("ath.localOnly")}</span>
            {t("ath.delWarn2")}
            <span className="text-paper">{t("ath.not")}</span>
            {t("ath.delWarn3")}
          </p>
          <div className="flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setConfirmDelete(null)}>
              {t("common.cancel")}
            </Btn>
            <Btn kind="danger" onClick={() => void doDelete()}>
              {t("ath.delTitle")}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale de confirmation : délier un compte d'une fiche */}
      {confirmUnlink && (
        <Modal title={t("ath.unlinkModalTitle")} onClose={() => setConfirmUnlink(null)}>
          <p className="font-mono text-xs text-paper-dim mb-3">
            {t("ath.unlinkBody", { name: confirmUnlink.acc.name, source: confirmUnlink.acc.source, code: confirmUnlink.athlete.opaque_code })}
          </p>
          <p className="text-signal font-mono text-xs leading-relaxed mb-5">
            {t("ath.unlinkWarn1")} <span className="text-paper">{t("ath.localOnly")}</span>{t("ath.unlinkWarn2")}
          </p>
          <div className="flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setConfirmUnlink(null)}>
              {t("common.cancel")}
            </Btn>
            <Btn kind="danger" onClick={() => void doUnlink()}>
              {t("ath.unlinkModalTitle")}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale de confirmation : supprimer une connexion Garmin (clé API ou SSO) */}
      {confirmDeleteConn && (
        <Modal title={t("ath.delConnTitle")} onClose={() => setConfirmDeleteConn(null)}>
          <p className="font-mono text-xs text-paper-dim mb-3">
            {t("ath.delConnBody", { label: confirmDeleteConn.label })}
          </p>
          <p className="text-signal font-mono text-xs leading-relaxed mb-5">
            {t("ath.delConnWarn1")}
            <span className="text-paper">{t("ath.delConnWarnEm")}</span>
            {t("ath.delConnWarn2")}
          </p>
          <div className="flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setConfirmDeleteConn(null)}>
              {t("common.cancel")}
            </Btn>
            <Btn kind="danger" onClick={() => void doDeleteConn()}>
              {t("ath.delConnBtn")}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale : LISTING des plans QuickCoach du client (lecture) — le
          coach CHOISIT un plan, puis valide la suppression en TAPANT LE
          TITRE EXACT (ÉCRITURE destructive, API privée : un seul match
          exact, sinon RIEN n'est supprimé). */}
      {qcPlans && (
        <Modal title={t("ath.qcPlansTitle", { alias: qcPlans.alias })} onClose={() => setQcPlans(null)}>
          <p className="font-mono text-xs text-paper-dim mb-4 leading-relaxed">
            {t("ath.qcPlansBody")}
          </p>
          {qcPlansBusy ? (
            <div className="mb-4 flex items-center gap-3 border hairline bg-ink-800 px-3 py-2">
              <Spinner size={14} />
              <p className="font-mono text-[10px] tracking-[0.15em] uppercase animate-pulse">
                {t("ath.qcPlansLoading")}
              </p>
            </div>
          ) : qcPlans.plans.length === 0 ? (
            <p className="font-mono text-xs text-paper-faint mb-4">{t("ath.qcPlansEmpty")}</p>
          ) : (
            <ul className="mb-4 space-y-2">
              {qcPlans.plans.map((p) => (
                <li key={p.planId} className="flex items-center justify-between gap-3 border hairline px-3 py-2">
                  <span className="font-mono text-sm text-paper">{p.title}</span>
                  <button
                    onClick={() => {
                      setQcDelete({ planId: p.planId, title: p.title });
                      setQcDeleteConfirm("");
                    }}
                    title={t("ath.qcPlanDeleteTitle", { title: p.title })}
                    className="font-mono text-[10px] tracking-[0.12em] uppercase text-signal/70 hover:text-signal transition-colors"
                  >
                    {t("ath.qcPlanDelete")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setQcPlans(null)}>
              {t("common.close")}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale : CONFIRMATION de la suppression d'un plan QuickCoach —
          le coach tape le TITRE EXACT (le bouton est inerte tant que la
          saisie n'est pas identique ; l'API re-vérifie côté serveur). */}
      {qcDelete && (
        <Modal title={t("ath.qcPlanDeleteTitle", { title: qcDelete.title })} onClose={() => setQcDelete(null)}>
          <p className="font-mono text-xs text-paper-dim mb-3 leading-relaxed">
            {t("ath.qcPlanDeleteBody", { title: qcDelete.title })}
          </p>
          <p className="text-signal font-mono text-xs leading-relaxed mb-5">
            {t("ath.qcPlanDeleteHint", { title: qcDelete.title })}
          </p>
          <Field label={t("ath.qcPlanDeleteField")}>
            <input
              className={inputClass}
              value={qcDeleteConfirm}
              onChange={(e) => setQcDeleteConfirm(e.target.value)}
              placeholder={qcDelete.title}
              autoFocus
            />
          </Field>
          <div className="mt-5 flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setQcDelete(null)}>
              {t("common.cancel")}
            </Btn>
            <Btn
              kind="danger"
              onClick={() => void doDeleteQcPlan()}
              disabled={qcDeleteConfirm !== qcDelete.title}
            >
              {t("common.delete")}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale : créer une fiche VIDE (pseudo, sans compte lié) */}
      {newBlank && (
        <Modal title={t("ath.newBlank")} onClose={() => setNewBlank(false)}>
          <p className="font-mono text-xs text-paper-dim mb-4 leading-relaxed">
            {t("ath.newBlankBody1")} <span className="text-paper">{t("ath.noAccount")}</span>{t("ath.newBlankBody2")}
          </p>
          <div className="space-y-3">
            <Field label={t("ath.realNameField")}>
              <input
                className={inputClass}
                value={blankReal}
                onChange={(e) => setBlankReal(e.target.value)}
                placeholder={t("ath.realNameEx")}
              />
            </Field>
            <Field
              label={t("ath.aliasField")}
              hint={t("ath.newBlankAliasHint")}
            >
              <input
                className={inputClass}
                value={blankAlias}
                onChange={(e) => setBlankAlias(e.target.value)}
                placeholder={t("ath.aliasEx2")}
              />
            </Field>
          </div>
          <div className="mt-5 flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setNewBlank(false)}>
              {t("common.cancel")}
            </Btn>
            <Btn
              onClick={() => void doCreateBlank()}
              disabled={blankReal.trim() === "" || blankAlias.trim() === ""}
            >
              {t("ath.createBlank")}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale de connexion Garmin — le MODE est fixé par le bouton cliqué
          (clé API OU SSO, mutuellement exclusifs par athlète). La connexion
          se crée sur la fiche ; en brouillon : pré-rempli `mock` /
          `mock://garmin`. */}
      {garmin && (
        <Modal
          title={garminMode === "key" ? t("ath.garminModalKey", { alias: garmin.alias }) : t("ath.garminModalSso", { alias: garmin.alias })}
          onClose={() => setGarmin(null)}
        >
          <p className="font-mono text-xs text-paper-dim mb-4 leading-relaxed">
            {garminMode === "key" ? (
              <>
                {t("ath.garminKeyBody1")}
                <span className="text-signal">{t("ath.byAthlete")}</span>
                {t("ath.garminKeyBody2")}
                <br />
                {t("ath.garminKeyBody3")}
              </>
            ) : (
              <>
                {t("ath.garminSsoBody1")}
                <span className="text-signal">{t("ath.ofAthlete")}</span>
                {t("ath.garminSsoBody2")}
                <br />
                {t("ath.garminSsoBody3")}
              </>
            )}
          </p>
          {garminBusy && (
            <div className="mb-4 flex items-center gap-3 border hairline bg-ink-800 px-3 py-2">
              <Spinner size={14} />
              <p className="font-mono text-[10px] tracking-[0.15em] uppercase animate-pulse">
                {garminMode === "sso"
                  ? t("ath.loadingSso")
                  : t("ath.loadingKey")}
              </p>
            </div>
          )}
          <div className="space-y-3">
            {garminMode === "key" ? (
              <Field label={t("ath.keyField")} hint={t("ath.keyHint")}>
                <input
                  className={inputClass}
                  type="password"
                  value={garminKey}
                  onChange={(e) => setGarminKey(e.target.value)}
                  placeholder="gapi_…"
                />
              </Field>
            ) : (
              <>
                <Field label={t("ath.emailField")} hint={t("ath.emailHint")}>
                  <input
                    className={inputClass}
                    value={garminUser}
                    onChange={(e) => setGarminUser(e.target.value)}
                    placeholder="athlete@example.com"
                  />
                </Field>
                <Field
                  label={t("ath.passField")}
                  hint={t("ath.passHint")}
                >
                  <input
                    className={inputClass}
                    type="password"
                    value={garminPass}
                    onChange={(e) => setGarminPass(e.target.value)}
                    placeholder="••••••••"
                  />
                </Field>
              </>
            )}
            {/* Pas de saisie d'URL : l'URL de référence du mode (défaut). */}
          </div>
          <div className="mt-5 flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setGarmin(null)} disabled={garminBusy}>
              {t("common.cancel")}
            </Btn>
            <Btn
              onClick={() => void doAddGarmin()}
              disabled={
                garminBusy ||
                (garminMode === "key" ? garminKey.trim() === "" : garminUser.trim() === "" || garminPass === "")
              }
            >
              {garminBusy ? (
                <span className="flex items-center gap-2">
                  <Spinner />
                  <span>{t("ath.creating")}</span>
                </span>
              ) : (
                t("ath.createLink", { code: garmin.opaque_code })
              )}
            </Btn>
          </div>
        </Modal>
      )}

      {/* Modale : lien temporaire Garmin SSO (mode « sans mot de passe ») —
          le coach COPIE l'URL et l'envoie à l'athlète. L'athlète l'ouvre SANS
          session HALex, y saisit SON e-mail + mot de passe Garmin ; le
          serveur fait le flux SSO d'office puis jette l'e-mail + le mdp
          (seul le refresh_token persiste, chiffré). */}
      {invite && (
        <Modal title={t("ath.inviteTitle", { alias: invite.alias })} onClose={() => setInvite(null)}>
          <p className="font-mono text-xs text-paper-dim mb-4 leading-relaxed">
            {t("ath.inviteBody1")}
            <span className="text-signal">{t("ath.their")}</span>
            {t("ath.inviteBody2")}
          </p>
          {inviteBusy ? (
            <div className="mb-4 flex items-center gap-3 border hairline bg-ink-800 px-3 py-2">
              <Spinner size={14} />
              <p className="font-mono text-[10px] tracking-[0.15em] uppercase animate-pulse">
                {t("ath.generating")}
              </p>
            </div>
          ) : inviteUrl ? (
            <>
              <Field label={t("ath.inviteField")}>
                <input className={inputClass} readOnly value={inviteUrl} onFocus={(e) => e.target.select()} />
              </Field>
              <p className="mt-2 font-mono text-[10px] text-paper-faint leading-relaxed">
                {t("ath.inviteNote")}
              </p>
              {inviteNote && <p className="mt-2 font-mono text-xs text-signal">{inviteNote}</p>}
            </>
          ) : null}
          <div className="mt-5 flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setInvite(null)}>
              {t("common.close")}
            </Btn>
            {inviteUrl && (
              <>
                <Btn kind="ghost" onClick={() => void checkInviteConnected()}>
                  {t("ath.checkConn")}
                </Btn>
                <Btn onClick={copyInviteUrl}>{inviteCopied ? t("common.copied") : t("common.copy")}</Btn>
              </>
            )}
          </div>
        </Modal>
      )}

      {/* Modale : lien de RÉVOCATION Garmin SSO (auto-service). Le coach
          génère le lien (1 par connexion vivante) et l'envoie à l'athlète,
          qui l'ouvre SANS session pour révoquer l'accès à SON compte Garmin.
          Le refresh_token est jeté au repos, le compte passe ROUGE dans
          l'UI, plus aucune donnée ne transite (Loi 25). */}
      {revoke && (
        <Modal title={t("ath.revokeTitle", { alias: revoke.alias })} onClose={() => setRevoke(null)}>
          <p className="font-mono text-xs text-paper-dim mb-4 leading-relaxed">
            {t("ath.revokeBody1")}
            <span className="text-signal">{t("ath.their")}</span>
            {t("ath.revokeBody2")}
            <span className="text-signal">{t("ath.revokeToken")}</span>
            {t("ath.revokeBody3")}
            <span className="text-signal">{t("ath.revokeRed")}</span>
            {t("ath.revokeBody4")}
          </p>
          {revokeBusy ? (
            <div className="mb-4 flex items-center gap-3 border hairline bg-ink-800 px-3 py-2">
              <Spinner size={14} />
              <p className="font-mono text-[10px] tracking-[0.15em] uppercase animate-pulse">
                {t("ath.generating")}
              </p>
            </div>
          ) : revokeUrl ? (
            <>
              <Field label={t("ath.revokeField")}>
                <input className={inputClass} readOnly value={revokeUrl} onFocus={(e) => e.target.select()} />
              </Field>
              <p className="mt-2 font-mono text-[10px] text-paper-faint leading-relaxed">
                {t("ath.revokeNote")}
              </p>
            </>
          ) : null}
          <div className="mt-5 flex items-center justify-end gap-3">
            <Btn kind="ghost" onClick={() => setRevoke(null)}>
              {t("common.close")}
            </Btn>
            {revokeUrl && (
              <Btn onClick={copyRevokeUrl}>{revokeCopied ? t("common.copied") : t("common.copy")}</Btn>
            )}
          </div>
        </Modal>
      )}

      {error && <p className="max-w-6xl mx-auto px-6 font-mono text-xs text-signal">{error}</p>}
    </div>
  );
}

function FilterGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <span className="font-mono text-[10px] tracking-[0.18em] uppercase text-paper-faint">{label}</span>
      <div className="flex border hairline">
        {children}
      </div>
    </div>
  );
}

function FilterTab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={
        "font-mono text-[10px] tracking-[0.12em] uppercase px-3 py-1 transition-colors " +
        (active ? "text-ink-950 bg-signal" : "text-paper-dim hover:text-paper")
      }
    >
      {children}
    </button>
  );
}

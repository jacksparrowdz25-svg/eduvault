/* =====================================================================
   EduVault - application de consultation sécurisée de cours et TD
   Fonctionne avec Supabase (base de données + stockage privé).
   Aucune installation : ce fichier est lu directement par le navigateur.
   ===================================================================== */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import * as pdfjsLib from "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
import { SUPABASE_URL, SUPABASE_KEY } from "./config.js";

// Le "worker" de pdf.js fait le gros du calcul sans bloquer l'écran
pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const BUCKET = "cours"; // nom du bucket privé créé par schema.sql

/* ---------------------------------------------------------------------
   ÉTAT GLOBAL DE L'APPLICATION
   --------------------------------------------------------------------- */
const etat = {
  user: null,        // utilisateur connecté (Supabase Auth)
  profil: null,      // ligne de la table "profiles" (contient le rôle)
  dossiers: [],      // tous les dossiers VISIBLES par l'utilisateur
  noeuds: new Map(), // id -> dossier (avec la liste de ses enfants)
  racines: [],       // dossiers de premier niveau (pour cet utilisateur)
  dossierId: null,   // dossier actuellement ouvert (null = accueil)
  fichiers: [],      // fichiers du dossier ouvert
  jetonVue: 0,       // sert à interrompre un rendu si on ferme la visionneuse
  minuteurFiligrane: null,
  minuteurVerif: null,
};
const estAdmin = () => etat.profil?.role === "admin";

/* ---------------------------------------------------------------------
   PETITS OUTILS
   --------------------------------------------------------------------- */
const $ = (sel) => document.querySelector(sel);
const alerte = (msg) => alert(msg);

/** Crée un élément HTML. Le texte est inséré en toute sécurité (pas de HTML injecté). */
function h(tag, attrs = {}, ...enfants) {
  const el = document.createElement(tag);
  for (const [cle, val] of Object.entries(attrs)) {
    if (cle === "class") el.className = val;
    else if (cle.startsWith("on")) el.addEventListener(cle.slice(2), val);
    else if (val === true) el.setAttribute(cle, "");
    else if (val !== false && val != null) el.setAttribute(cle, val);
  }
  for (const e of enfants.flat()) if (e != null && e !== false) el.append(e);
  return el;
}

const comparer = (a, b) => a.nom.localeCompare(b.nom, "fr", { numeric: true });

function formatTaille(octets) {
  if (!octets) return "";
  return octets < 1024 * 1024
    ? Math.round(octets / 1024) + " Ko"
    : (octets / 1024 / 1024).toFixed(1) + " Mo";
}

/* ---------------------------------------------------------------------
   THÈME CLAIR / SOMBRE
   --------------------------------------------------------------------- */
function appliquerTheme() {
  let theme = null;
  try { theme = localStorage.getItem("theme"); } catch { /* ignoré */ }
  if (!theme) theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
}
function basculerTheme() {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("theme", theme); } catch { /* ignoré */ }
}

/* ---------------------------------------------------------------------
   PROTECTION ANTI-COPIE (dissuasion : impossible à rendre 100 % étanche)
   --------------------------------------------------------------------- */
function installerProtections() {
  // On laisse les champs de saisie fonctionner normalement
  const dansUnChamp = (cible) => cible instanceof Element && cible.closest("input, textarea, select");

  // Pas de clic droit / appui long, ni copier, couper, glisser, sélection
  document.addEventListener("contextmenu", (e) => { if (!dansUnChamp(e.target)) e.preventDefault(); });
  ["copy", "cut", "dragstart", "selectstart"].forEach((nom) =>
    document.addEventListener(nom, (e) => { if (!dansUnChamp(e.target)) e.preventDefault(); })
  );

  // Raccourcis clavier courants
  document.addEventListener("keydown", (e) => {
    const touche = e.key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    const bloque =
      (ctrl && ["s", "p", "u"].includes(touche)) ||                 // enregistrer, imprimer, code source
      e.key === "F12" ||                                            // outils développeur
      (ctrl && e.shiftKey && ["i", "j", "c"].includes(touche)) ||   // outils développeur
      e.key === "PrintScreen" ||
      (!dansUnChamp(e.target) && ctrl && ["c", "x", "a"].includes(touche));
    if (bloque) { e.preventDefault(); e.stopPropagation(); }
  });

  // PrintScreen : on vide le presse-papiers et on masque le document un instant
  document.addEventListener("keyup", (e) => {
    if (e.key === "PrintScreen") {
      try { navigator.clipboard.writeText(" "); } catch { /* ignoré */ }
      masquerTemporairement(1500);
    }
  });

  // Si la fenêtre perd le focus ou change d'onglet, le document est masqué
  document.addEventListener("visibilitychange", () => basculerMasque(document.hidden));
  window.addEventListener("blur", () => basculerMasque(true));
  window.addEventListener("focus", () => basculerMasque(false));
}

function basculerMasque(masque) {
  $("#visionneuse").classList.toggle("masque", masque);
}
function masquerTemporairement(ms) {
  basculerMasque(true);
  setTimeout(() => basculerMasque(document.hidden), ms);
}

/* ---------------------------------------------------------------------
   CONNEXION / DÉCONNEXION
   --------------------------------------------------------------------- */
function afficherConnexion(message = "") {
  fermerVisionneuse();
  etat.user = null;
  etat.profil = null;
  $("#appli").hidden = true;
  $("#ecran-connexion").hidden = false;
  $("#erreur-connexion").textContent = message;
}

async function connexion(evenement) {
  evenement.preventDefault();
  const bouton = evenement.target.querySelector("button[type=submit]");
  bouton.disabled = true;
  $("#erreur-connexion").textContent = "";

  const { data, error } = await supabase.auth.signInWithPassword({
    email: $("#champ-email").value.trim(),
    password: $("#champ-mdp").value,
  });
  bouton.disabled = false;

  if (error) {
    $("#erreur-connexion").textContent = "E-mail ou mot de passe incorrect.";
    return;
  }
  $("#champ-mdp").value = "";
  await ouvrirSession(data.user);
}

async function deconnexion() {
  await supabase.auth.signOut();
  afficherConnexion();
}

/** Charge le profil + les dossiers, puis affiche l'application. */
async function ouvrirSession(user) {
  etat.user = user;
  const { data, error } = await supabase.from("profiles").select("*").eq("id", user.id).single();
  if (error || !data) {
    await supabase.auth.signOut();
    afficherConnexion("Profil introuvable. Contacte l'administrateur.");
    return;
  }
  etat.profil = data;

  await chargerDossiers();
  $("#ecran-connexion").hidden = true;
  $("#appli").hidden = false;
  $("#info-user").textContent = user.email;
  $("#outils-admin").hidden = !estAdmin();
  await ouvrirDossier(null);
}

/* ---------------------------------------------------------------------
   DOSSIERS ET FICHIERS
   --------------------------------------------------------------------- */
async function chargerDossiers() {
  // Grâce aux règles RLS, un lecteur ne reçoit QUE les dossiers autorisés
  const { data, error } = await supabase.from("folders").select("*");
  if (error) { alerte("Erreur de chargement des dossiers : " + error.message); return; }

  etat.dossiers = data.sort(comparer);
  etat.noeuds = new Map(etat.dossiers.map((d) => [d.id, { ...d, enfants: [] }]));
  etat.racines = [];
  for (const noeud of etat.noeuds.values()) {
    // Si le parent n'est pas visible (cas d'un lecteur), le dossier devient une racine
    const parent = noeud.parent_id ? etat.noeuds.get(noeud.parent_id) : null;
    (parent ? parent.enfants : etat.racines).push(noeud);
  }
  dessinerArbre();
}

async function ouvrirDossier(id) {
  etat.dossierId = id;
  etat.fichiers = [];
  if (id) {
    const { data, error } = await supabase.from("files").select("*").eq("folder_id", id);
    if (error) alerte("Erreur de chargement des fichiers : " + error.message);
    else etat.fichiers = data.sort(comparer);
  }
  dessinerArbre();
  dessinerContenu();
}

function choisir(id) {
  fermerMenu();
  ouvrirDossier(id);
}

/* ---------- Dessin de la barre latérale ---------- */
function dessinerArbre() {
  const accueil = h("button", {
    class: "noeud" + (etat.dossierId === null ? " actif" : ""),
    onclick: () => choisir(null),
  }, "🏠 Accueil");
  $("#arbre").replaceChildren(accueil, ...etat.racines.map((n) => brancheArbre(n, 0)));
}

function brancheArbre(noeud, niveau) {
  return h("div", {},
    h("button", {
      class: "noeud" + (noeud.id === etat.dossierId ? " actif" : ""),
      style: `padding-left:${12 + niveau * 16}px`,
      onclick: () => choisir(noeud.id),
    }, "📁 " + noeud.nom),
    ...noeud.enfants.map((e) => brancheArbre(e, niveau + 1))
  );
}

/* ---------- Dessin de la zone principale ---------- */
function dessinerContenu() {
  // Fil d'Ariane
  const chemin = [];
  let n = etat.dossierId ? etat.noeuds.get(etat.dossierId) : null;
  while (n) {
    chemin.unshift(n);
    n = n.parent_id ? etat.noeuds.get(n.parent_id) : null;
  }
  $("#fil").replaceChildren(
    h("button", { class: "lien", onclick: () => ouvrirDossier(null) }, "Accueil"),
    ...chemin.flatMap((d) => [" › ", h("button", { class: "lien", onclick: () => ouvrirDossier(d.id) }, d.nom)])
  );

  const courant = etat.dossierId ? etat.noeuds.get(etat.dossierId) : null;
  const sousDossiers = courant ? courant.enfants : etat.racines;
  const vide = !sousDossiers.length && !etat.fichiers.length;

  let messageVide = "Aucun contenu disponible ici.";
  if (vide && etat.dossierId === null && !estAdmin()) messageVide = "Aucun dossier ne t'a encore été attribué.";
  if (vide && estAdmin()) messageVide = "Ce dossier est vide. Utilise les boutons ci-dessus pour ajouter du contenu.";

  $("#liste").replaceChildren(
    sousDossiers.length ? h("h2", { class: "section" }, "Dossiers") : null,
    sousDossiers.length ? h("div", { class: "grille" }, sousDossiers.map(carteDossier)) : null,
    etat.fichiers.length ? h("h2", { class: "section" }, "Fichiers") : null,
    etat.fichiers.length ? h("div", { class: "grille" }, etat.fichiers.map(carteFichier)) : null,
    vide ? h("p", { class: "vide doux" }, messageVide) : null
  );

  // On ne peut importer que dans un dossier ouvert
  $("#btn-importer").disabled = !etat.dossierId;
}

function carteDossier(d) {
  return h("div", { class: "carte" },
    h("button", { class: "carte-corps", onclick: () => ouvrirDossier(d.id) },
      h("span", { class: "ico" }, "📁"),
      h("span", { class: "nom" }, d.nom)),
    estAdmin() ? actionsAdmin("dossier", d) : null
  );
}

function carteFichier(f) {
  const ico = f.mime_type === "application/pdf" ? "📄" : "🖼️";
  return h("div", { class: "carte" },
    h("button", { class: "carte-corps", onclick: () => ouvrirVisionneuse(f) },
      h("span", { class: "ico" }, ico),
      h("span", { class: "nom" }, f.nom),
      h("span", { class: "meta" }, formatTaille(f.taille))),
    estAdmin() ? actionsAdmin("fichier", f) : null
  );
}

function actionsAdmin(type, objet) {
  return h("span", { class: "actions" },
    h("button", { class: "icone petit", title: "Renommer", onclick: () => renommer(type, objet) }, "✏️"),
    h("button", { class: "icone petit", title: "Supprimer", onclick: () => supprimer(type, objet) }, "🗑️")
  );
}

/* ---------------------------------------------------------------------
   ACTIONS ADMINISTRATEUR : dossiers, import, renommer, supprimer
   (les règles RLS refusent ces actions à tout autre utilisateur)
   --------------------------------------------------------------------- */
async function nouveauDossier() {
  const nom = prompt("Nom du nouveau dossier :");
  if (!nom || !nom.trim()) return;
  const { error } = await supabase.from("folders").insert({ parent_id: etat.dossierId, nom: nom.trim() });
  if (error) return alerte("Création impossible : " + error.message);
  await chargerDossiers();
  dessinerContenu();
}

async function importer(listeFichiers) {
  if (!etat.dossierId) return alerte("Ouvre d'abord un dossier pour y importer des fichiers.");
  const fichiers = [...listeFichiers];
  const zoneEtat = $("#etat-import");
  let reussis = 0;

  for (const [i, f] of fichiers.entries()) {
    // Certains téléphones ne renseignent pas le type : on le déduit de l'extension
    const type = f.type || (f.name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "");
    if (type !== "application/pdf" && !type.startsWith("image/")) {
      alerte(`« ${f.name} » ignoré : seuls les PDF et les images sont acceptés.`);
      continue;
    }
    zoneEtat.textContent = `Envoi ${i + 1}/${fichiers.length} : ${f.name}…`;

    // Nom de fichier "propre" dans le stockage (sans accents ni caractères spéciaux)
    const propre = f.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
    const chemin = `${etat.dossierId}/${crypto.randomUUID()}-${propre}`;

    const envoi = await supabase.storage.from(BUCKET).upload(chemin, f, { contentType: type, upsert: false });
    if (envoi.error) { alerte(`Échec de l'envoi de « ${f.name} » : ${envoi.error.message}`); continue; }

    const ajout = await supabase.from("files").insert({
      folder_id: etat.dossierId, nom: f.name, mime_type: type, storage_path: chemin, taille: f.size,
    });
    if (ajout.error) {
      await supabase.storage.from(BUCKET).remove([chemin]); // on nettoie si l'enregistrement échoue
      alerte(`Échec de l'enregistrement de « ${f.name} » : ${ajout.error.message}`);
      continue;
    }
    reussis++;
  }

  zoneEtat.textContent = reussis ? `✅ ${reussis} fichier(s) importé(s).` : "";
  $("#champ-fichiers").value = "";
  await ouvrirDossier(etat.dossierId);
}

async function renommer(type, objet) {
  const nom = prompt("Nouveau nom :", objet.nom);
  if (!nom || !nom.trim() || nom.trim() === objet.nom) return;
  const table = type === "dossier" ? "folders" : "files";
  const { error } = await supabase.from(table).update({ nom: nom.trim() }).eq("id", objet.id);
  if (error) return alerte("Renommage impossible : " + error.message);
  await chargerDossiers();
  await ouvrirDossier(etat.dossierId);
}

/** Identifiant d'un dossier + de tous ses sous-dossiers. */
function idsDescendants(id) {
  const ids = [id];
  for (const enfant of etat.noeuds.get(id).enfants) ids.push(...idsDescendants(enfant.id));
  return ids;
}

async function supprimer(type, objet) {
  if (type === "fichier") {
    if (!confirm(`Supprimer définitivement « ${objet.nom} » ?`)) return;
    await supabase.storage.from(BUCKET).remove([objet.storage_path]);
    const { error } = await supabase.from("files").delete().eq("id", objet.id);
    if (error) return alerte("Suppression impossible : " + error.message);
  } else {
    if (!confirm(`Supprimer le dossier « ${objet.nom} » avec tout son contenu (sous-dossiers et fichiers) ?`)) return;
    const ids = idsDescendants(objet.id);
    // On supprime d'abord les fichiers réels dans le stockage
    const { data: fichiers } = await supabase.from("files").select("storage_path").in("folder_id", ids);
    if (fichiers?.length) await supabase.storage.from(BUCKET).remove(fichiers.map((x) => x.storage_path));
    const { error } = await supabase.from("folders").delete().eq("id", objet.id);
    if (error) return alerte("Suppression impossible : " + error.message);
    if (etat.dossierId && ids.includes(etat.dossierId)) etat.dossierId = objet.parent_id ?? null;
  }
  await chargerDossiers();
  await ouvrirDossier(etat.dossierId);
}

/* ---------------------------------------------------------------------
   GESTION DES ACCÈS (admin) : quel lecteur voit quels dossiers
   --------------------------------------------------------------------- */
async function ouvrirAcces() {
  $("#modal-acces").hidden = false;
  const { data, error } = await supabase
    .from("profiles").select("id, email").eq("role", "lecteur").order("email");
  if (error) return alerte("Erreur : " + error.message);

  $("#acces-user").replaceChildren(
    h("option", { value: "" }, data.length ? "— Choisir un utilisateur —" : "Aucun lecteur pour l'instant"),
    ...data.map((u) => h("option", { value: u.id }, u.email))
  );
  $("#acces-liste").replaceChildren();
}

async function chargerAccesUtilisateur(userId) {
  const zone = $("#acces-liste");
  if (!userId) return zone.replaceChildren();

  const { data, error } = await supabase.from("folder_access").select("folder_id").eq("user_id", userId);
  if (error) return alerte("Erreur : " + error.message);
  const accordes = new Set(data.map((a) => a.folder_id));

  const lignes = [];
  const parcourir = (noeud, niveau) => {
    lignes.push(h("label", { class: "ligne-acces", style: `padding-left:${niveau * 18 + 6}px` },
      h("input", { type: "checkbox", checked: accordes.has(noeud.id), onchange: (e) => basculerAcces(userId, noeud.id, e.target) }),
      "📁 " + noeud.nom));
    noeud.enfants.forEach((e) => parcourir(e, niveau + 1));
  };
  etat.racines.forEach((r) => parcourir(r, 0));
  zone.replaceChildren(...(lignes.length ? lignes : [h("p", { class: "doux petit" }, "Aucun dossier : crées-en d'abord.")]));
}

async function basculerAcces(userId, dossierId, caseACocher) {
  caseACocher.disabled = true;
  const reponse = caseACocher.checked
    ? await supabase.from("folder_access").insert({ user_id: userId, folder_id: dossierId })
    : await supabase.from("folder_access").delete().eq("user_id", userId).eq("folder_id", dossierId);
  if (reponse.error) {
    caseACocher.checked = !caseACocher.checked; // on annule visuellement
    alerte("Modification impossible : " + reponse.error.message);
  }
  caseACocher.disabled = false;
}

/* ---------------------------------------------------------------------
   VISIONNEUSE : PDF et images dessinés dans des <canvas>
   Le fichier est téléchargé avec la session de l'utilisateur (aucun lien public),
   puis affiché sans bouton de téléchargement ni d'impression.
   --------------------------------------------------------------------- */
async function ouvrirVisionneuse(fichier) {
  const jeton = ++etat.jetonVue;
  const zone = $("#vis-zone");
  $("#vis-titre").textContent = fichier.nom;
  zone.replaceChildren(h("p", { class: "message" }, "Chargement du document…"));
  $("#visionneuse").hidden = false;
  document.body.style.overflow = "hidden";
  demarrerFiligrane();

  try {
    const { data: blob, error } = await supabase.storage.from(BUCKET).download(fichier.storage_path);
    if (error) throw error;
    if (jeton !== etat.jetonVue) return; // la visionneuse a été fermée entre-temps

    if (fichier.mime_type === "application/pdf") await afficherPdf(blob, zone, jeton);
    else if (fichier.mime_type.startsWith("image/")) await afficherImage(blob, zone);
    else zone.replaceChildren(h("p", { class: "message" }, "Format non pris en charge."));
  } catch (e) {
    if (jeton === etat.jetonVue) {
      zone.replaceChildren(h("p", { class: "message" }, "Impossible d'ouvrir ce document : " + (e.message || e)));
    }
  }
}

async function afficherPdf(blob, zone, jeton) {
  const pdf = await pdfjsLib.getDocument({ data: await blob.arrayBuffer() }).promise;
  zone.replaceChildren();
  const ratio = Math.min(window.devicePixelRatio || 1, 2); // limite la mémoire utilisée
  const largeurDispo = Math.max(zone.clientWidth - 16, 200);

  for (let i = 1; i <= pdf.numPages; i++) {
    if (jeton !== etat.jetonVue) return; // visionneuse fermée : on arrête le rendu
    const page = await pdf.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const echelle = Math.min(largeurDispo / base.width, 2);
    const vue = page.getViewport({ scale: echelle * ratio });

    const canvas = h("canvas");
    canvas.width = vue.width;
    canvas.height = vue.height;
    canvas.style.width = vue.width / ratio + "px";
    canvas.style.height = vue.height / ratio + "px";
    zone.append(canvas);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: vue }).promise;
  }
}

async function afficherImage(blob, zone) {
  const image = await createImageBitmap(blob);
  const canvas = h("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  canvas.getContext("2d").drawImage(image, 0, 0);
  zone.replaceChildren(canvas);
}

function fermerVisionneuse() {
  etat.jetonVue++;
  clearInterval(etat.minuteurFiligrane);
  clearInterval(etat.minuteurVerif);
  $("#visionneuse").hidden = true;
  $("#visionneuse").classList.remove("masque");
  $("#vis-zone").replaceChildren();
  document.body.style.overflow = "";
}

/* ---------------------------------------------------------------------
   FILIGRANE DYNAMIQUE : e-mail + date/heure, mis à jour toutes les 10 s
   --------------------------------------------------------------------- */
function motifFiligrane() {
  const toile = document.createElement("canvas");
  toile.width = 380;
  toile.height = 230;
  const g = toile.getContext("2d");
  g.translate(toile.width / 2, toile.height / 2);
  g.rotate(-Math.PI / 6);
  g.textAlign = "center";
  g.font = "bold 15px sans-serif";
  g.fillStyle = "rgba(128, 128, 128, 0.32)";
  g.fillText(etat.user?.email ?? "", 0, -8);
  g.font = "13px sans-serif";
  g.fillText(new Date().toLocaleString("fr-FR"), 0, 14);
  return toile.toDataURL();
}

function dessinerFiligrane() {
  $("#filigrane").style.backgroundImage = `url(${motifFiligrane()})`;
}

function demarrerFiligrane() {
  dessinerFiligrane();
  clearInterval(etat.minuteurFiligrane);
  clearInterval(etat.minuteurVerif);
  etat.minuteurFiligrane = setInterval(dessinerFiligrane, 10000);

  // Si quelqu'un supprime ou masque le filigrane (outils développeur), on ferme le document
  etat.minuteurVerif = setInterval(() => {
    const f = document.getElementById("filigrane");
    const style = f ? getComputedStyle(f) : null;
    const intact = f && style.display !== "none" && style.visibility !== "hidden" && parseFloat(style.opacity) > 0.5;
    if (!intact) {
      fermerVisionneuse();
      alerte("Le document a été fermé : le filigrane de protection a été modifié.");
      location.reload();
    }
  }, 1500);
}

/* ---------------------------------------------------------------------
   MENU (téléphone)
   --------------------------------------------------------------------- */
function basculerMenu() {
  const ouvert = $("#barre-laterale").classList.toggle("ouverte");
  $("#voile").hidden = !ouvert;
}
function fermerMenu() {
  $("#barre-laterale").classList.remove("ouverte");
  $("#voile").hidden = true;
}

/* ---------------------------------------------------------------------
   DÉMARRAGE
   --------------------------------------------------------------------- */
async function demarrer() {
  appliquerTheme();
  installerProtections();

  // Branchement des boutons
  $("#form-connexion").addEventListener("submit", connexion);
  $("#btn-deconnexion").addEventListener("click", deconnexion);
  $("#btn-theme").addEventListener("click", basculerTheme);
  $("#btn-menu").addEventListener("click", basculerMenu);
  $("#voile").addEventListener("click", fermerMenu);
  $("#vis-fermer").addEventListener("click", fermerVisionneuse);
  $("#btn-nouveau-dossier").addEventListener("click", nouveauDossier);
  $("#btn-importer").addEventListener("click", () => $("#champ-fichiers").click());
  $("#champ-fichiers").addEventListener("change", (e) => importer(e.target.files));
  $("#btn-acces").addEventListener("click", ouvrirAcces);
  $("#acces-fermer").addEventListener("click", () => ($("#modal-acces").hidden = true));
  $("#acces-user").addEventListener("change", (e) => chargerAccesUtilisateur(e.target.value));

  // Si la session expire ou si l'utilisateur est déconnecté ailleurs
  supabase.auth.onAuthStateChange((evenement) => {
    if (evenement === "SIGNED_OUT" && etat.user) afficherConnexion();
  });

  // Session déjà ouverte ? (le navigateur la mémorise)
  const { data: { session } } = await supabase.auth.getSession();
  $("#chargement").hidden = true;
  if (session) await ouvrirSession(session.user);
  else afficherConnexion();
}

demarrer();

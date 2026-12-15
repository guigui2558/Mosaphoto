# Mosaphoto

Application web qui crée un **mur de photos** (mosaïque) à partir de 1 à 100 photos,
avec une composition **automatique** qui tient compte de l'orientation de chaque photo.

Aucune installation, aucun serveur : ouvrez `index.html` dans un navigateur
(ou publiez le dossier sur GitHub Pages). Les photos ne quittent jamais l'ordinateur.

## Fonctions

- **Jusqu'à 100 photos** (glisser-déposer ou sélection), doublons ignorés, retrait individuel.
- **3 formats** : Paysage (16:9), Portrait (9:16) Carré (1:1, 1080 × 1080) et 4:5 (1080 × 1350), les deux formats de publication Instagram.
- **2 qualités** : 4K (3840 × 2160) et 1080p (1920 × 1080). La composition est identique entre les deux.
- **Carrousel Instagram** (2 à 20 slides) : la mosaïque est découpée en plusieurs images
  4:5 ou carrées, téléchargées ensemble ou partagées d'un coup (Instagram…) sur mobile.
  Deux modes : une mosaïque par slide (aucune photo coupée, photos réparties intelligemment
  entre les slides) ou effet panorama (photos à cheval entre les slides quand on fait défiler).
- **Composition intelligente** (`js/layout.js`) :
  - mise en page « justifiée » : un portrait prend une tuile haute et étroite, un paysage une tuile large ;
  - répartition optimale des photos en rangées (programmation dynamique) ;
  - recherche locale : mélange portraits/paysages, échanges de photos et **empilement de deux
    photos** dans une tuile pour remplir exactement le cadre ;
  - compare rangées, colonnes et (pour ≤ 16 photos) un découpage en blocs, et garde la
    composition qui **recadre le moins** (souvent < 1 %) avec des tailles homogènes ;
  - recadrage résiduel centré sur le **point d'intérêt** de chaque photo (zone la plus détaillée).
- **Fond d'écran de cet appareil** : format à la taille exacte de l'écran (pixels physiques,
  en portrait sur téléphone), pour un fond d'écran sans recadrage. Option « Laisser le haut
  libre pour l'heure » (10–50 %) remplie d'une photo floutée, de la couleur de fond, ou d'une
  seule photo (utile pour l'effet de profondeur de l'horloge Xiaomi HyperOS).
- **Cadre identique** : toutes les photos au même ratio (auto, 1:1, 4:5, 2:3, 3:2, 16:9),
  en grille régulière centrée.
- **Photo principale** : ★ sur une vignette pour la mettre en grand (bloc sur un côté, le
  reste autour) ; en carrousel elle ouvre la 1re slide. Compatible avec le cadre identique.
- **Prévisualiser avant de télécharger** : le bouton principal rend l'image finale et l'affiche
  en plein écran (slides à faire défiler, heure simulée pour un fond d'écran) ; on télécharge
  ou on partage depuis cet aperçu. Le bouton retour d'Android ferme l'aperçu.
- **Composition perso** : glisser une photo sur une autre pour les échanger, toucher une
  photo puis la faire glisser pour la recadrer, la mettre en principale ou la retirer.
- Réglages : espacement, coins arrondis, couleur de fond, bordure, garder l'ordre d'import,
  bouton « Autre composition ».
- Orientation EXIF respectée (photos de smartphone).
- **Photos et réglages mémorisés** sur l'appareil (IndexedDB + localStorage) : après un
  rechargement, tout est encore là sans réimporter. le bouton « Effacer toutes les photos » vide ce cache.

## Optimisation du poids

- Les originaux ne sont jamais gardés décodés en mémoire : seules des vignettes servent à l'aperçu,
  et chaque original est décodé puis libéré un par un lors de l'export.
- Chaque photo est réduite à la taille exacte de sa tuile, avec une réduction progressive (meilleure netteté).
- Export **JPEG** ou **WebP** (plus léger), qualité réglable, métadonnées supprimées.
- **Poids max** (1 / 2 / 5 / 10 Mo) : la qualité est ajustée automatiquement (dichotomie)
  pour rester sous la limite avec la meilleure qualité possible.

Exemple : 60 photos (12,9 Mo d'originaux) → mosaïque 4K JPEG d'environ 0,4–3 Mo selon le contenu.

## Débruitage (`denoise.html`)

Onglet à part pour retirer le bruit numérique d'une photo, sans l'effet « peau lisse ».

- **JPEG / PNG** et **RAW** (DNG, CR2/CR3, NEF, ARW, RAF, ORF, RW2…), décodés dans le navigateur par LibRaw.
- Le bruit est **mesuré** sur la photo (selon la luminosité), puis retiré par le GPU (WebGL2) :
  moyennes non locales (NL-means) sur la luminance, ondelettes guidées par les contours sur la couleur
  et sur le bruit à grosse échelle. Une part de la texture d'origine est remise (« Détails préservés »).
- Pour les RAW, le traitement se fait **avant** la courbe de gamma, sur les données linéaires (bien plus efficace).
- Visionneuse avant/après à 100 % / 200 %, déplaçable, avec un trait de comparaison et une mini-carte.
- Export pleine résolution en JPEG, WebP ou PNG.
- **Export DNG pour Lightroom** (fichiers RAW). Capteurs de Bayer (Canon, Nikon, Sony, Panasonic, OM…) :
  **DNG brut mosaïqué**, comme ceux d'Adobe DNG Converter : les valeurs du capteur, débruitées, avec
  niveaux de noir/blanc, motif de Bayer, recadrage et orientation d'origine. Lightroom le traite comme le
  RAW (mêmes profils et couleurs). Fujifilm X-Trans : DNG linéaire (16 bits flottants), comme le
  « DNG amélioré » de Lightroom.
- Visionneuse : vue « Ajusté » (photo entière), 100 %, 200 %, plein écran.
- RAW testés : Canon (CR2, CR3), Nikon (NEF), Sony (ARW), Fujifilm (RAF, X-Trans), OM System / Olympus (ORF),
  Panasonic (RW2), DNG (Leica, smartphones, drones). Le décodeur (LibRaw 2024) connaît les boîtiers jusqu'aux
  EOS R1 / R5 II, Z6III, X100VI, A7C R…
- Erreurs avec un code (RAW-01 fichier non reconnu, RAW-02 abîmé/incomplet, RAW-03 mémoire, RAW-04 ouvert en
  local, RAW-05 décodeur non chargé, RAW-06 type non géré, IMG-01/02, GPU-01/02, EXP-01/02).

Limites : nécessite WebGL2 ; le décodage RAW ne fonctionne qu'avec le site hébergé (pas en `file://`) ;
les métadonnées EXIF ne sont recopiées que dans le DNG ; les très grosses photos (> 40 Mpx) peuvent saturer la mémoire d'un téléphone.

### Défloutage

Section « Flou » : **Bougé** (flou en ligne droite, longueur + direction, détection automatique
par le cepstre de la zone affichée) ou **Mise au point** (flou gaussien). Déconvolution de
Richardson-Lucy sur la luminance déjà débruitée (GPU), appliquée aussi aux exports et au DNG.

## Installer comme une application (Android, ordinateur)

Mosaphoto est une PWA : depuis le site en ligne, Chrome ou Edge proposent de l'installer
(bouton **Installer** en haut à droite, ou menu ⋮ → *Installer l'application* / *Ajouter à l'écran d'accueil*).
Elle s'ouvre alors en plein écran, avec son icône et des raccourcis Mosaïque / Débruitage
(appui long sur l'icône), et fonctionne **hors ligne**, y compris le décodage RAW.
Les mises à jour du site arrivent automatiquement à la prochaine ouverture avec une connexion.

## Mise en ligne

Avant chaque mise en ligne, lancer `./bump-version.sh` : il change le `?v=` des CSS/JS dans les
pages, pour que le navigateur ne mélange jamais une page neuve avec un ancien script en cache.

## Fichiers

- `index.html` — interface
- `css/style.css` — styles
- `manifest.webmanifest`, `sw.js`, `js/pwa.js`, `icons/` — installation (PWA) et mode hors ligne
- `js/layout.js` — moteur de composition (utilisable aussi sous Node : `require('./js/layout.js')`)
- `js/layout-worker.js` — calcul de la composition en arrière-plan (Web Worker)
- `js/app.js` — import, aperçu, rendu et export
- `denoise.html`, `js/denoise-app.js` — page de débruitage
- `js/denoise-engine.js` — moteur de débruitage (shaders WebGL2, estimation du bruit)
- `js/dng-writer.js` — écriture du DNG linéaire (flottants 16 bits, Deflate)
- `vendor/libraw-wasm/` — décodeur RAW (LibRaw en WebAssembly, voir `LICENSE-NOTICE.md`)

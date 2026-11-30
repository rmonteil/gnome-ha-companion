# Home Assistant Companion pour GNOME

Extension GNOME Shell (45 à 50) qui affiche les données de
[Home Assistant](https://www.home-assistant.io/) dans la barre supérieure et
permet de piloter les entités depuis un menu.

<p>
  <img src="docs/menu.png" alt="Menu de l’extension" width="320">
  <img src="docs/prefs-connection.png" alt="Préférences : connexion" width="420">
</p>

## Fonctionnalités

- **Temps réel** : connexion à l’API WebSocket de Home Assistant
  (`subscribe_entities`), sans interrogation périodique. Reconnexion
  automatique avec délai progressif et détection des connexions mortes
  (ping toutes les 30 s).
- **Barre supérieure** : les entités de votre choix, avec icône et format
  de texte personnalisable (`{value}`, `{state}`, `{unit}`, `{name}`).
- **Menu** : les entités de votre choix, regroupées par domaine, avec leur
  état traduit (« Ouvert », « Détecté », « Verrouillé »…) et, en option, la
  date de dernière modification. Un sous-menu optionnel liste **toutes** les
  entités de Home Assistant par domaine.
- **Actions** : allumer ou éteindre lumières, interrupteurs, ventilateurs,
  automatisations ; verrouiller ou déverrouiller ; ouvrir ou fermer les volets ;
  lancer scènes et scripts ; appuyer sur les boutons. Un clic sur un capteur
  ouvre son historique dans Home Assistant.
- **Affichage conditionnel** : une entité de la barre ou du menu peut
  n’apparaître que lorsque d’autres entités sont dans un état donné (« est »,
  « n’est pas », « est supérieur à », « est inférieur à », plusieurs valeurs
  séparées par des virgules). Les conditions se combinent en ET / OU, avec des
  groupes imbriqués : par exemple « mouvement détecté ET (nuit OU luminosité
  inférieure à 10) ». Par
  exemple : la caméra de l’entrée seulement quand un mouvement est détecté.
  Quand l’entité apparaît, l’extension peut envoyer une notification GNOME
  et ouvrir le menu.
  L’entité reste affichée tant que les conditions sont remplies, ou pendant
  une durée fixe (en secondes) à partir du moment où elles le deviennent.
- **Caméras et images** : les entités `camera.*` du menu affichent la vidéo en
  direct (flux MJPEG de Home Assistant, jusqu’à 15 images par seconde) tant que
  le menu est ouvert, ou en option une image rafraîchie toutes les 2 secondes
  (réglable). Une caméra sans flux vidéo passe d’elle-même à l’image
  rafraîchie. Les entités `image.*` (par exemple le dernier instantané d’une
  détection, fourni par Frigate, Reolink…) affichent leur image.
- **Texte selon l’état** : par entité, remplacer l’état affiché (par exemple
  « on » → « Activé », ou « Chaud ({value}) » au-dessus de 25).
- **Couleurs** : couleur de l’icône et du texte par entité, et règles selon
  l’état (par exemple orange au-dessus de 25 °C).
- **Effets quand la valeur change** : par entité de la barre, un fond animé
  derrière l’entité quand sa valeur change (fixe, battement de cœur,
  respiration, clignotement, comète, contour défilant, changement de teinte),
  avec sa couleur et sa durée, ou jusqu’à l’ouverture du menu. Le bouton
  « Essayer » le joue tout de suite. Quatre préréglages : Alerte, Mouvement,
  Info et Discret.
- **Sauvegarde** : export des réglages dans un fichier JSON et import, par
  exemple sur un autre ordinateur (Apparence → Sauvegarde). Le jeton d’accès
  n’est pas exporté.
- **Une seule liste d’entités** dans les préférences, réordonnable par glisser-déposer : chaque entité se règle
  une fois, sur sa propre page, avec une section « Barre supérieure » et une
  section « Menu ». Par défaut, le menu reprend les couleurs et les conditions
  de la barre ; il peut aussi avoir les siennes. Les caméras peuvent choisir
  vidéo en direct ou image rafraîchie une par une.
- **Contrôles avancés** sous les entités du menu : curseur de luminosité
  (lumières), de volume (lecteurs), de position (volets), de vitesse
  (ventilateurs) et de valeur (`input_number`, `number`), boutons − / + pour la
  consigne des thermostats.
- **Regroupement** du menu par domaine ou **par pièce** (zones définies dans
  Home Assistant, directement ou via l’appareil).
- **Favoris** : dans les sous-menus « Toutes les entités », l’étoile ajoute
  ou retire une entité du menu.
- **Notifications de Home Assistant** : les nouvelles notifications
  persistantes s’affichent sur le bureau GNOME, sont listées dans le menu (avec
  un compteur dans la barre) et peuvent être ignorées depuis le menu.
- **Indicateur de connexion** : état dans le menu, icône atténuée et toujours
  visible hors connexion, compte à rebours avant la prochaine tentative de
  reconnexion.
- **URL interne / externe selon le réseau**, comme l’application Android
  officielle : l’URL interne est utilisée quand l’ordinateur est connecté à un
  des réseaux Wi-Fi du domicile (détection par NetworkManager), l’URL externe
  partout ailleurs. Option pour considérer les connexions filaires comme
  « au domicile », ou pour forcer une URL.
- **Jeton d’accès dans le trousseau GNOME** (libsecret). Repli sur les
  paramètres de l’extension si le trousseau n’est pas disponible.
- **Préférences libadwaita** : connexion (avec test), réseaux du domicile
  (bouton « Ajouter comme réseau du domicile »), choix et ordre des entités,
  nom et icône personnalisés par entité (avec un sélecteur d’icônes ou une
  image), icône et texte, icône seule ou texte seul, par entité et séparément
  pour la barre et le menu, position dans la barre, décimales…
- **Icônes de Home Assistant** : les icônes Material Design (`mdi:…`) sont
  incluses. L’icône définie pour une entité dans Home Assistant est utilisée
  dans la barre et le menu, et le sélecteur d’icônes des préférences propose
  toutes les icônes `mdi:` en plus de celles de GNOME.
- Traduit en français.

<p>
  <img src="docs/menu-controls.png" alt="Contrôles avancés et notifications" width="320">
</p>

<p>
  <img src="docs/prefs-entities.png" alt="Préférences : entités" width="380">
  <img src="docs/prefs-appearance.png" alt="Préférences : apparence" width="380">
</p>

### Exemple : caméra affichée lors d’une détection

1. Onglet **Entités**, ajoutez la caméra au menu (et à la barre si vous voulez
   la voir apparaître dans la barre).
2. Cliquez sur sa ligne dans l’onglet Entités pour ouvrir sa page, ouvrez
   « Conditions d’affichage », cliquez sur **+** et
   saisissez `binary_sensor.mouvement_entree` **est** `on`.
3. Activez « Envoyer une notification quand elle apparaît » et, si vous voulez
   que l’image s’affiche d’elle-même, « Ouvrir le menu quand elle apparaît ».

<p>
  <img src="docs/camera.png" alt="Caméra affichée après une détection" width="320">
  <img src="docs/prefs-conditions.png" alt="Conditions d’affichage" width="420">
</p>

## Installation

Dépendances : GNOME Shell 45 ou plus récent, `gettext` et `glib-compile-schemas`
pour la construction. NetworkManager (libnm) et libsecret sont présents sur
toutes les installations GNOME standard.

```sh
git clone https://github.com/rmonteil/gnome-ha-companion.git
cd gnome-ha-companion
make install
```

Puis déconnectez-vous et reconnectez-vous (Wayland), et activez l’extension :

```sh
gnome-extensions enable ha-companion@rmonteil.github.io
```

## Configuration

1. Dans Home Assistant, ouvrez votre profil, onglet **Sécurité**, et créez un
   **jeton d’accès longue durée**.
2. Ouvrez les préférences de l’extension (application Extensions, ou
   `gnome-extensions prefs ha-companion@rmonteil.github.io`).
3. Onglet **Connexion** : renseignez l’URL interne (par exemple
   `http://192.168.1.10:8123`), l’URL externe (par exemple
   `https://maison.example.org`) et le jeton, puis cliquez sur **Tester**.
4. Ajoutez vos réseaux Wi-Fi du domicile (le bouton « Ajouter comme réseau du
   domicile » ajoute le réseau actuel).
5. Onglet **Entités** : cliquez sur **Ajouter des entités**, cherchez vos
   entités et ajoutez-les à la barre ou au menu avec les boutons **Barre** et
   **Menu**. Cliquez ensuite sur une entité de la liste pour la régler.

## Développement

```sh
make test   # tests des modules (client WebSocket contre un faux Home Assistant, choix d’URL, formatage)
make pot    # met à jour po/*.pot et po/*.po
make pack   # construit build/ha-companion@rmonteil.github.io.shell-extension.zip
```

Un faux serveur Home Assistant est fourni pour essayer l’extension sans
installation réelle :

```sh
gjs -m tests/runFakeServer.js 8123   # URL http://127.0.0.1:8123, jeton « test-token »
```

Pour tester dans une session imbriquée :
`dbus-run-session -- gnome-shell --nested --wayland` (GNOME 45 à 48) ou
`dbus-run-session -- gnome-shell --devkit --wayland` (GNOME 49 et plus).

### Organisation du code

| Fichier | Rôle |
| --- | --- |
| `extension.js` | Point d’entrée : réglages, choix de l’URL, cycle de vie |
| `indicator.js` | Indicateur de la barre et menu |
| `notifier.js` | Notifications du bureau |
| `prefs.js` | Fenêtre de préférences (libadwaita) |
| `iconPicker.js` | Sélecteur d’icônes des préférences |
| `lib/haClient.js` | Client WebSocket Home Assistant (Soup 3) |
| `lib/network.js` | Détection du Wi-Fi (libnm) et choix URL interne/externe |
| `lib/tokenStore.js` | Stockage du jeton dans le trousseau (libsecret) |
| `lib/entities.js` | Noms, états traduits, icônes, actions |
| `lib/conditions.js` | Conditions d’affichage |
| `lib/configFile.js` | Export et import des réglages |
| `lib/effects.js` | Effets de fond de la barre |
| `lib/entityList.js` | Liste des entités des préférences et migration |
| `lib/mdi.js` | Icônes Material Design (`mdi:`) |
| `lib/mjpeg.js` | Lecture du flux vidéo MJPEG des caméras |

## Licence

GPL-2.0-or-later

Les icônes Material Design (`icons/mdi/`) viennent de
[Pictogrammers](https://pictogrammers.com/) et sont distribuées sous licence
Apache 2.0 (voir `icons/mdi/LICENSE`). Pour les mettre à jour :
`npm pack @mdi/svg && tar xzf mdi-svg-*.tgz && tools/update-mdi.py package`.

# Home Assistant Companion for GNOME

A GNOME Shell extension (45 to 50) that shows
[Home Assistant](https://www.home-assistant.io/) data in the top bar and
controls entities from a menu.

<p>
  <img src="docs/menu.png" alt="Menu of the extension" width="320">
  <img src="docs/prefs-connection.png" alt="Preferences: server" width="480">
</p>

## Features

- **Real time**: connects to the Home Assistant WebSocket API
  (`subscribe_entities`), without polling, only for the entities you use
  (every entity only while the menu with "all entities" is open).
  Reconnects automatically with an increasing delay, right away after the
  computer resumes, and detects dead connections (ping every 30 s). Areas,
  devices and entities renamed or moved in Home Assistant are followed live;
  an entity whose id is renamed stays in the top bar and the menu.
- **Top bar**: the entities you choose, with their icon and a custom text
  format (`{value}`, `{state}`, `{unit}`, `{name}`).
- **Menu**: the entities you choose, grouped by domain, with their translated
  state ("Open", "Detected", "Locked"…) and, optionally, when they last
  changed. An optional submenu lists **all** the entities of Home Assistant by
  domain.
- **History graphs**: next to the numeric sensors of the menu, a small graph
  of the last 24 hours (adjustable, from the history of Home Assistant).
- **Actions**: turn lights, switches, fans and automations on or off; lock or
  unlock; open or close covers; run scenes and scripts; press buttons.
  Clicking a sensor opens its history in Home Assistant.
- **Rules**: per entity, an ordered list of "When <conditions> → then
  <actions>". Conditions are on the entity or on any other one ("is", "is
  not", "is above", "is below", several values separated by commas, or
  "changes"), combined with AND / OR in nested groups: for example "motion
  detected AND (night OR brightness below 10)". Actions: show the entity
  (as long as the rule is met, or for a set time), play an effect, change
  the color of the icon and of the text, replace the text ("Hot
  ({value})"), open the card of the entity, send a GNOME notification. Each
  rule applies to the top bar, the menu or both, and the highest rule met
  wins. An entity can be visible always, or only when a rule shows it (for
  example the entrance camera only while motion is detected).
- **Card**: a small window under the entity in the top bar, made of blocks:
  camera, graph of the history (numbers, or on/off states as steps), other
  entities with their controls, state and attributes. It opens with a
  click ("Open its card") or with a rule, for a set time; by default it
  shows the camera of a camera, the graph of a sensor, or the entity itself.
- **Effects**: an animated background behind an entity of the top bar
  (static, heartbeat, breathing, blink, comet, marching ants, hue shift),
  with its color and its duration, or until the menu is opened, played by a
  rule. Four presets: Alert, Motion, Info and Subtle. The **Try** button of
  a rule plays its effect and opens its card right away.
- Settings of older versions (display conditions, colors, texts depending
  on the state, effects) are converted to rules automatically.
- **Cameras and images**: the `camera.*` entities of the menu show live video
  (MJPEG stream of Home Assistant, up to 15 images per second) while the menu
  is open, or optionally an image refreshed every 2 seconds (adjustable). A
  camera without a video stream falls back to refreshed images by itself. The
  `image.*` entities (for example the last snapshot of a detection, from
  Frigate, Reolink…) show their image.
- **Action on click**, set separately for the top bar and the menu: open
  the menu (default in the top bar), toggle the entity, open its card, show
  its history, open a page of Home Assistant (`/lovelace/energy`) or a URL, run any action
  (for example `input_number.set_value` with `{"value": 20}`) on this entity,
  another one or none, or do nothing.
- **Backup**: export the settings to a JSON file and import them, for example
  on another computer (Backup section of the preferences). The access token is not exported.
- **Preferences like GNOME Settings**: a sidebar with the sections (Server,
  Entities, Top Bar, Menu, Assist, Notifications, This Computer, Keyboard
  Shortcuts, Backup, About) and a search that finds any setting or entity.
  The Server section shows the state of the connection, with a dot in the
  sidebar.
- **One list of entities** in the preferences, reordered by drag and drop:
  each entity is set up once, on its own page: appearance (where it is
  shown, name, icon, display, visibility), rules, card and action on click.
  Each camera can use live video or refreshed images.
- **Rich controls** under the entities of the menu: sliders for brightness
  (lights), volume (media players), position (covers), speed (fans) and value
  (`input_number`, `number`), − / + buttons for the target temperature of
  thermostats.
- **Grouping** of the menu by domain or **by room** (areas defined in Home
  Assistant, directly or through the device).
- **Assist**: type a sentence in the menu ("turn off the kitchen", "what is
  the temperature in the living room?") and read the answer of the
  conversation agent of Home Assistant. The sentence runs through an Assist
  pipeline, like the Assist dialog of Home Assistant: the preferred
  assistant, or the one chosen in the preferences (Entities → Options →
  Assistant), with its agent, language and "prefer handling commands
  locally" option. When the computer is registered (see below) and given an
  area in Home Assistant, sentences without a room use that area: "turn on
  the light" turns on the light of the office. When Home Assistant found no
  matching device, the menu says what to check (exposed to Assist, name,
  area). Up and Down recall the previous sentences. A conversation continues
  for 5 minutes.
- **Display precision**: numbers use the display precision set for the
  entity in Home Assistant (unless a number of decimal places is set in the
  preferences).
- **Keyboard shortcuts** (Keyboard Shortcuts section): up to 10 shortcuts that work
  anywhere in GNOME, to toggle an entity, run any Home Assistant action (for
  example `light.turn_off` on `all` to turn off everything, or a script),
  send a sentence to Assist (the answer shows as a notification) or open the
  menu.
- **Favorites**: in the "All entities" submenus, the star adds an entity to
  the menu or removes it.
- **Home Assistant notifications**: new persistent notifications show on the
  GNOME desktop, are listed in the menu (with a counter in the top bar) and
  can be dismissed from the menu.
- **Notifications with buttons**: turn on "Register this computer"
  (This Computer section) and the computer becomes a device of Home Assistant, like
  the mobile app, with its own `notify.mobile_app_<name>` action.
  Notifications sent to it show on the desktop, with their buttons
  (`data.actions`); a button fires the `mobile_app_notification_action` event,
  or opens its `uri`. `clear_notification` and `tag` work as on the phone.
  Renaming the computer keeps the same device in Home Assistant (with its
  area and entities). If the device is deleted in Home Assistant while the
  option is on, the computer registers again.
- **Sensors of the computer** (with the same registration): screen locked,
  user active (keyboard or mouse in the last 5 minutes, screen unlocked),
  suspended, battery level and state, each one can be turned off. For automations like "I leave my desk →
  turn off the office". The extension keeps running on the lock screen to
  report it, with its indicator hidden there. Suspend waits (a few seconds at
  most) for "suspended" to reach Home Assistant. A sensor that Home Assistant
  lost (entity deleted) is registered again.
- **Connection indicator**: state in the menu, dimmed icon always shown while
  offline, countdown to the next reconnection attempt.
- **Internal / external URL depending on the network**, like the official
  Android app: the internal URL is used while the computer is connected to
  one of the home Wi-Fi networks (detected with NetworkManager), the external
  URL everywhere else. Options to treat wired connections as "at home", or to
  force a URL.
- **Access token in the GNOME keyring** (libsecret), falling back to the
  settings of the extension when the keyring is not available. Invalid
  (self-signed) certificates can be accepted for the internal URL only.
- **Suggestions while typing** in the preferences: the fields of entities
  show the matching entities (name, entity id, state and icon), the fields of
  actions the actions of Home Assistant, and the fields of values the values
  the entity can take. Arrows and Enter, or a click, pick one.
- **libadwaita preferences**: connection (with a test), home networks ("Add
  as a home network" button), choice and order of the entities, custom name
  and icon per entity (with an icon picker or an image), icon and text, icon
  only or text only, per entity and separately for the top bar and the menu,
  position in the top bar, decimal places…
- **Home Assistant icons**: the Material Design icons (`mdi:…`) are included.
  The icon set for an entity in Home Assistant is used in the top bar and the
  menu, and the icon picker of the preferences offers every `mdi:` icon as
  well as the GNOME ones.
- Translated into French.

<p>
  <img src="docs/menu-controls.png" alt="Rich controls and notifications" width="320">
</p>

<p>
  <img src="docs/prefs-entities.png" alt="Preferences: entities" width="480">
  <img src="docs/prefs-rule.png" alt="Preferences: a rule of an entity" width="480">
</p>

<p>
  <img src="docs/prefs-shortcuts.png" alt="Preferences: keyboard shortcuts" width="480">
</p>

### Example: camera shown on detection

1. In the **Entities** section, add the motion sensor
   (`binary_sensor.entrance_motion`) to the top bar, and open its page.
2. Set **Visible** to "When a rule shows it".
3. Add a rule: "When its state is `on`", then turn on "Show the entity",
   "Effect in the top bar" (for example the Motion preset), "Open the card"
   (30 seconds) and "Notification".
4. Open **Card** and add a "Camera" block with the entrance camera, and an
   "Entities" block with the entrance light.

<p>
  <img src="docs/card.png" alt="Card opened by a rule after a detection" width="320">
  <img src="docs/prefs-entity.png" alt="Page of an entity" width="480">
  <img src="docs/prefs-card.png" alt="Card of an entity in the preferences" width="480">
</p>

### Example: notification with buttons

```yaml
action: notify.mobile_app_desktop
data:
  title: Gate
  message: Someone is at the gate
  data:
    tag: gate
    actions:
      - action: OPEN_GATE
        title: Open
      - action: URI
        title: Camera
        uri: /lovelace/cameras
```

An automation triggered by the `mobile_app_notification_action` event with
`action: OPEN_GATE` then opens the gate.

## Installation

Dependencies: GNOME Shell 45 or later, `gettext` and `glib-compile-schemas` to
build. NetworkManager (libnm) and libsecret are part of every standard GNOME
installation.

```sh
git clone https://github.com/rmonteil/gnome-ha-companion.git
cd gnome-ha-companion
make install
```

Then log out and back in (Wayland), and enable the extension:

```sh
gnome-extensions enable ha-companion@rmonteil.github.io
```

## Setup

1. In Home Assistant, open your profile, **Security** tab, and create a
   **long-lived access token**.
2. Open the preferences of the extension (Extensions app, or
   `gnome-extensions prefs ha-companion@rmonteil.github.io`).
3. **Server** section: enter the internal URL (for example
   `http://192.168.1.10:8123`), the external URL (for example
   `https://home.example.org`) and the token, then click **Test**.
4. Open "Home networks" and add your home Wi-Fi networks (the "Add as home
   network" button adds the current one).
5. **Entities** section: click **Add Entities**, search your entities and add
   them to the top bar or the menu with the **Top bar** and **Menu** buttons.
   Then click an entity of the list to set it up.

## Development

```sh
make test   # module tests (WebSocket client against a fake Home Assistant, URL choice, formatting)
make pot    # updates po/*.pot and po/*.po
make pack   # builds build/ha-companion@rmonteil.github.io.shell-extension.zip
```

To publish a new version on extensions.gnome.org, see
[docs/PUBLISHING.md](docs/PUBLISHING.md).

A fake Home Assistant server is included to try the extension without a real
installation:

```sh
gjs -m tests/runFakeServer.js 8123   # URL http://127.0.0.1:8123, token "test-token"
```

To test in a nested session:
`dbus-run-session -- gnome-shell --nested --wayland` (GNOME 45 to 48) or
`dbus-run-session -- gnome-shell --devkit --wayland` (GNOME 49 and later).

Code, comments, documentation, commits and pull requests are written in
English. User-facing strings are English in the source, marked for gettext,
and translated in `po/`.

### Code layout

| File | Role |
| --- | --- |
| `extension.js` | Entry point: settings, URL choice, life cycle |
| `indicator.js` | Top bar indicator and menu |
| `notifier.js` | Desktop notifications |
| `prefs.js` | Preferences window (libadwaita): the sections and their pages |
| `prefsLayout.js` | Sidebar, search and navigation of the preferences window |
| `prefsShortcuts.js` | Keyboard shortcuts page of the preferences |
| `prefsEditors.js` | Editors of the preferences: conditions, colors, actions on click |
| `prefsRules.js` | Rules and card of an entity in the preferences |
| `prefsCompletion.js` | Suggestions of the text fields of the preferences |
| `iconPicker.js` | Icon picker of the preferences |
| `lib/haClient.js` | Home Assistant WebSocket client (Soup 3) |
| `lib/network.js` | Wi-Fi detection (libnm) and internal/external URL choice |
| `lib/tokenStore.js` | Token storage in the keyring (libsecret) |
| `lib/entities.js` | Names, translated states, icons, actions |
| `lib/clickActions.js` | Actions on click of the entities |
| `lib/completion.js` | Matching and items of the suggestions |
| `lib/conditions.js` | Conditions of the rules |
| `lib/rules.js` | Rules of the entities, and conversion of older settings |
| `lib/card.js` | Card of an entity: its blocks |
| `lib/assist.js` | Assist conversations |
| `lib/configFile.js` | Export and import of the settings |
| `lib/effects.js` | Background effects of the top bar |
| `lib/entityList.js` | List of entities of the preferences, and migration |
| `lib/history.js` | History graphs of the menu |
| `lib/mobileApp.js` | Registration as a device, notifications with buttons |
| `lib/shortcuts.js` | Keyboard shortcuts and their actions |
| `lib/pcSensors.js` | Sensors of the computer sent to Home Assistant |
| `lib/mdi.js` | Material Design icons (`mdi:`) |
| `lib/mjpeg.js` | MJPEG video stream of the cameras |

## License

GPL-2.0-or-later

The Material Design icons (`icons/mdi/`) come from
[Pictogrammers](https://pictogrammers.com/) and are distributed under the
Apache 2.0 license (see `icons/mdi/LICENSE`). To update them:
`npm pack @mdi/svg && tar xzf mdi-svg-*.tgz && tools/update-mdi.py package`.

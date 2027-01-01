# Home Assistant Companion for GNOME

A GNOME Shell extension (45 to 50) that shows
[Home Assistant](https://www.home-assistant.io/) entities in the top bar,
controls them from a menu, and reacts to what happens at home: rules,
animated effects, a card with a camera, Assist, notifications with buttons
and keyboard shortcuts.

<p>
  <img src="docs/panel.png" alt="Entities in the top bar: a temperature shown in red by a rule, and a motion sensor with a blinking effect" width="600">
</p>

<p>
  <img src="docs/menu.png" alt="Menu of the extension" width="360">
  <img src="docs/card.png" alt="Card opened under the motion sensor by a rule" width="400">
</p>

## Contents

- [Features](#features)
  - [Top bar and menu](#top-bar-and-menu)
  - [Rules, effects and the card](#rules-effects-and-the-card)
  - [Assist and keyboard shortcuts](#assist-and-keyboard-shortcuts)
  - [Notifications and this computer](#notifications-and-this-computer)
  - [Connection](#connection)
  - [Preferences](#preferences)
- [Installation](#installation)
- [Setup](#setup)
- [Configuration file](#configuration-file)
- [Examples](#examples)
- [Development](#development)
- [License](#license)

## Features

### Top bar and menu

- **Real time**: connects to the Home Assistant WebSocket API
  (`subscribe_entities`), without polling, only for the entities you use
  (every entity only while the "All entities" submenu is open). Areas,
  devices and entities renamed or moved in Home Assistant are followed live;
  an entity whose id is renamed stays in the top bar and the menu.
- **Top bar**: the entities you choose, with their icon and a text format
  (`{value}`, `{state}`, `{unit}`, `{name}`), as icon and text, icon only or
  text only, at the position you choose.
- **Menu**: the entities you choose, grouped by domain or **by room** (areas
  of Home Assistant, directly or through the device), with their translated
  state ("Open", "Detected", "Locked"…) and, optionally, when they last
  changed. An optional submenu lists **all** the entities of Home Assistant
  by domain; its star adds an entity to the menu or removes it.
- **Actions**: turn lights, switches, fans and automations on or off; lock or
  unlock; open or close covers; run scenes and scripts; press buttons.
- **Rich controls**: sliders for brightness (lights), volume (media
  players), position (covers), speed (fans) and value (`input_number`,
  `number`), − / + buttons for the target temperature of thermostats.
- **History graphs**: next to the numeric sensors of the menu, a small graph
  of the last 24 hours (adjustable).
- **Cameras and images**: `camera.*` entities show **live video** (MJPEG
  stream of Home Assistant, up to 15 images per second) while the menu is
  open, or an image refreshed every 2 seconds (adjustable, per camera). A
  camera without a video stream falls back to refreshed images by itself.
  `image.*` entities (for example the last snapshot of a detection, from
  Frigate, Reolink…) show their image.
- **Action on click**, set per entity and separately for the top bar and the
  menu: open the menu (default in the top bar), toggle the entity, open its
  card, show its history, open a page of Home Assistant
  (`/lovelace/energy`) or a URL, run any action (for example
  `input_number.set_value` with `{"value": 20}`) on this entity, another one
  or none, or do nothing. A menu row that does nothing on click is not
  highlighted under the pointer.
- **Display precision**: numbers use the display precision set for the
  entity in Home Assistant, unless a number of decimal places is set in the
  preferences.
- **Home Assistant icons**: the Material Design icons (`mdi:…`) are
  included. The icon set for an entity in Home Assistant is used in the top
  bar and the menu, and the icon picker offers every `mdi:` icon as well as
  the GNOME ones, or an image.

<p>
  <img src="docs/menu-camera.png" alt="History graphs and live camera in the menu" width="360">
</p>

### Rules, effects and the card

Each entity has an ordered list of rules: **"When <conditions>, then
<actions>"**.

- **Conditions** on the entity or on any other one: "is", "is not", "is
  above", "is below" (several values separated by commas), or "changes",
  combined with AND / OR in nested groups, for example "motion detected AND
  (night OR brightness below 10)".
- **Actions**: show the entity (as long as the rule is met, or for a set
  time), play an effect, change the color of the icon and of the text,
  replace the text ("Hot ({value})"), open the card of the entity, send a
  GNOME notification, play a sound.
- Showing the entity, its color and its text each apply to the top bar,
  the menu or both, so a rule can change the text in the top bar only and
  the color everywhere. Effects play in the top bar. From top to bottom,
  the highest rule met wins.
- An entity can be **visible always, or only when a rule shows it**: for
  example the motion sensor of the entrance only while motion is detected.
- **Effects**: an animated background behind an entity of the top bar
  (static, heartbeat, breathing, blink, comet, marching ants, hue shift),
  with its color and duration, or until the menu is opened. Four presets:
  Alert, Motion, Info and Subtle. The **Try** button of a rule plays its
  effect and its sound and opens its card right away.
- **Sounds**: a rule can play a sound of the desktop sound theme (bell,
  message, alarm clock, warning…) or any sound file (OGG, WAV…), with a
  button to listen to it. With a "changes" condition, the sound plays at
  each change, for example a doorbell when the entrance door opens. When
  several rules fire at the same time, only the first sound plays.
- **Card**: a small window under the entity in the top bar, made of blocks:
  camera, history graph (numbers, or on/off states as steps), other entities
  with their controls, state and attributes. It opens with a click ("Open
  its card") or with a rule, for a set time. Without setup it shows the
  camera of a camera, the graph of a sensor, or the entity itself.
- Settings of older versions (display conditions, colors, texts depending on
  the state, effects) are converted to rules automatically.

<p>
  <img src="docs/prefs-entity.png" alt="Page of an entity: appearance, rules, card and action on click" width="480">
  <img src="docs/prefs-rule.png" alt="A rule: when the motion sensor is on, show it, blink, open the card and notify" width="480">
</p>

### Assist and keyboard shortcuts

- **Assist**: type a sentence in the menu ("turn off the kitchen", "what is
  the temperature in the living room?") and read the answer. The sentence
  runs through an **Assist pipeline**, like the Assist dialog of Home
  Assistant: the preferred assistant or the one chosen in the Assist
  section, with its agent, language and "prefer handling commands locally"
  option. When this computer is registered (see below) and given an area in
  Home Assistant, sentences without a room use that area: "turn on the
  light" turns on the light of the office. When Home Assistant found no
  matching device, the menu says what to check (exposed to Assist, name,
  area). Up and Down recall the previous sentences; a conversation continues
  for 5 minutes.
- **Keyboard shortcuts**: up to 10 shortcuts that work anywhere in GNOME,
  to toggle an entity, run any Home Assistant action (for example
  `light.turn_off` on `all`, or a script), send a sentence to Assist (the
  answer shows as a notification) or open the menu.

<p>
  <img src="docs/prefs-shortcuts.png" alt="Keyboard shortcuts section" width="480">
</p>

### Notifications and this computer

- **Home Assistant notifications**: new persistent notifications show on the
  GNOME desktop, are listed in the menu (with a counter in the top bar) and
  can be dismissed from the menu.
- **Register this computer** (This Computer section): the computer becomes a
  device of Home Assistant, like the mobile app, with its own
  `notify.mobile_app_<name>` action. Notifications sent to it show on the
  desktop **with their buttons** (`data.actions`): a button fires the
  `mobile_app_notification_action` event, or opens its `uri`. Only web
  pages (`http`, `https`, or a path of Home Assistant) are opened.
  `clear_notification` and `tag` work as on the phone. Renaming the computer
  keeps the same device (with its area and entities); if the device is
  deleted in Home Assistant while the option is on, the computer registers
  again.
- **Sensors of the computer** (with the same registration): screen locked,
  user active (keyboard or mouse in the last 5 minutes, screen unlocked),
  suspended, battery level and state; each one can be turned off. For
  automations like "I leave my desk → turn off the office". The extension
  keeps running on the lock screen to report it, with its indicator hidden
  there. Suspend waits (a few seconds at most) for "suspended" to reach Home
  Assistant.

<p>
  <img src="docs/notification.png" alt="Notification with buttons sent by Home Assistant" width="480">
  <img src="docs/prefs-computer.png" alt="This Computer section" width="480">
</p>

### Connection

- **Internal / external URL depending on the network**, like the official
  Android app: the internal URL while connected to one of the home Wi-Fi
  networks (detected with NetworkManager), the external URL everywhere
  else. Options to treat wired connections as "at home", or to force a URL.
- Reconnects automatically with an increasing delay, right away after the
  computer resumes, and detects dead connections (ping every 30 s). The
  menu shows the state of the connection; the icon is dimmed while offline,
  with a countdown to the next attempt.
- **Access token in the GNOME keyring** (libsecret), falling back to the
  settings of the extension when no keyring is available. Invalid
  (self-signed) certificates can be accepted for the internal URL only, and
  only on a home network when some are set: away from home, an invalid
  certificate may be an interception of the token. The token is not sent
  along when Home Assistant redirects to another server.

### Preferences

- **Like GNOME Settings**: a sidebar with the sections (Server, Entities,
  Top Bar, Menu, Assist, Notifications, This Computer, Keyboard Shortcuts,
  Backup, About) and a **search** that finds any setting or entity. The
  Server section shows the state of the connection, with a dot in the
  sidebar.
- **One list of entities**, reordered by drag and drop. Each entity is set
  up once, on its own page: appearance (where it is shown, name, icon,
  display, visibility), rules, card and action on click.
- **Suggestions while typing**: entity fields suggest the matching entities
  (name, entity id, state and icon), action fields the actions of Home
  Assistant, value fields the values the entity can take. Arrows and Enter,
  or a click, pick one.
- **Configuration file**: the settings are also kept in
  `~/.config/ha-companion/config.json`, so they can be versioned in git.
  See [Configuration file](#configuration-file).
- **Backup**: export the settings to a JSON file and import them, for
  example on another computer. The access token is not exported. An import
  replaces the current settings after a confirmation, which tells when the
  file changes the address of Home Assistant.
- Translated into French.

<p>
  <img src="docs/prefs-entities.png" alt="Entities section" width="480">
  <img src="docs/prefs-search.png" alt="Search in the preferences" width="480">
</p>
<p>
  <img src="docs/prefs-completion.png" alt="Suggestions of entities while typing" width="480">
  <img src="docs/prefs-click-action.png" alt="Action on click with suggestions of actions" width="480">
</p>

## Installation

Requirements: GNOME Shell 45 or later; `gettext` and `glib-compile-schemas`
to build. NetworkManager (libnm) and libsecret are part of every standard
GNOME installation.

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
4. Still in **Server**, open **Home networks** and add your home Wi-Fi
   networks (the "Add as home network" button adds the current one).
5. **Entities** section: click **Add Entities**, search your entities and
   add them to the top bar or the menu with the **Top bar** and **Menu**
   buttons. Then click an entity of the list to set it up.

<p>
  <img src="docs/prefs-server.png" alt="Server section" width="480">
</p>

## Configuration file

The extension keeps its settings in a JSON file, by default
`~/.config/ha-companion/config.json`, in sync with the preferences:

- a change in the preferences rewrites the file;
- a change of the file (edited by hand, `git pull`) applies at once. A
  setting missing from the file goes back to its default.

The file only holds the settings that differ from their default, with
sorted keys, so diffs stay short:

```json
{
  "format": "ha-companion-settings",
  "version": 2,
  "settings": {
    "entity-order": ["sensor.living_room_temperature", "light.office"],
    "entity-overrides": {
      "sensor.living_room_temperature": {"icon": "mdi:thermometer"}
    },
    "internal-url": "http://homeassistant.local:8123",
    "panel-entities": ["sensor.living_room_temperature"]
  }
}
```

The keys are those of the GSettings schema
(`schemas/org.gnome.shell.extensions.ha-companion.gschema.xml`). To keep
the file in a repository, choose its path in **Backup > Configuration file**
or make `~/.config/ha-companion/config.json` a symbolic link to it.

The file holds no secret: the access token stays in the keyring of each
computer, and the registration of the computer in Home Assistant (with its
webhook) and its device name stay in the settings of each computer. The
option that accepts invalid certificates is not in the file either: it is
set on each computer.

A file that is not valid JSON is never overwritten: a notification tells
what is wrong, and the extension keeps its settings until the file is
fixed. Values that do not fit their setting are skipped, with a
notification. When both the file and the settings changed while the
extension was off, the file wins.

## Examples

### Camera on detection

1. In the **Entities** section, add the motion sensor
   (`binary_sensor.entrance_motion`) to the top bar, and open its page.
2. Set **Visible** to "When a rule shows it".
3. **Add a rule**: "If `binary_sensor.entrance_motion` is `on`", then turn on
   "Show the entity", "Effect in the top bar" (for example the Motion
   preset), "Open the card" (20 seconds) and "Notification".
4. Open **Card** and add a "Camera" block with the entrance camera, an
   "Entities" block with the entrance light and the lock, and a "Graph"
   block.

When motion is detected, the sensor appears in the top bar with its effect
and the card opens under it (see the screenshots at the top).

<p>
  <img src="docs/prefs-card.png" alt="Card of an entity in the preferences" width="480">
</p>

### Temperature in red when it is hot

On the page of `sensor.living_room_temperature`, add a rule "If
`sensor.living_room_temperature` is above `21`", then turn on **Color** (red)
and **Text** (`Hot ({value})`).

### Notification with buttons

Turn on **Register this computer** (This Computer section), then:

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

### Turn everything off with a shortcut

In **Keyboard Shortcuts**, add a shortcut, choose "Run an action", enter
`light.turn_off` and the entity `all`, and record the keys (for example
Super+Alt+O).

## Development

```sh
make test   # module tests (WebSocket client against a fake Home Assistant, URL choice, rules…)
make pot    # updates po/*.pot and po/*.po
make pack   # builds build/ha-companion@rmonteil.github.io.shell-extension.zip
```

To publish a new version on extensions.gnome.org, see
[docs/PUBLISHING.md](docs/PUBLISHING.md).

A fake Home Assistant server is included to try the extension without a real
installation (it is also the one used for the screenshots):

```sh
gjs -m tests/runFakeServer.js 8123   # URL http://127.0.0.1:8123, token "test-token"
```

To test in a nested session:
`dbus-run-session -- gnome-shell --nested --wayland` (GNOME 45 to 48) or
`dbus-run-session -- gnome-shell --devkit --wayland` (GNOME 49 and later).

Code, comments, documentation, commits and pull requests are written in
English. User-facing strings are English in the source, marked for gettext,
and translated in `po/`. The screenshots of this README are taken with the
interface in English (`LANG=en_US.UTF-8`).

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
| `lib/image.js` | Decodes camera images at the size they are shown |
| `lib/assist.js` | Assist conversations through the Assist pipeline |
| `lib/configFile.js` | Settings as JSON: export, import, configuration file |
| `lib/configSync.js` | Keeps the configuration file and the settings in sync |
| `lib/effects.js` | Background effects of the top bar |
| `lib/colors.js` | Colors of the rules |
| `lib/entityList.js` | List of entities of the preferences, and migration |
| `lib/history.js` | History graphs |
| `lib/mobileApp.js` | Registration as a device, notifications with buttons |
| `lib/pcSensors.js` | Sensors of the computer sent to Home Assistant |
| `lib/sleepMonitor.js` | Suspend and resume of the computer |
| `lib/shortcuts.js` | Keyboard shortcuts and their actions |
| `lib/mdi.js` | Material Design icons (`mdi:`) |
| `lib/mjpeg.js` | MJPEG video stream of the cameras |

## License

GPL-2.0-or-later

The Material Design icons (`icons/mdi/`) come from
[Pictogrammers](https://pictogrammers.com/) and are distributed under the
Apache 2.0 license (see `icons/mdi/LICENSE`). To update them:
`npm pack @mdi/svg && tar xzf mdi-svg-*.tgz && tools/update-mdi.py package`.

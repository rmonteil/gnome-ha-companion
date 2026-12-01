# Publishing on extensions.gnome.org

## Build the package

```sh
make test
make pack   # build/ha-companion@rmonteil.github.io.shell-extension.zip
```

The zip contains the JavaScript files, `metadata.json`, `stylesheet.css`, the
icons (including `icons/mdi/mdi.json`), the GSettings schema (XML only: GNOME
45 and later compile it themselves), the compiled translations and `LICENSE`.
Tests, `po/`, `tools/` and the documentation are left out.

Before each upload, update `version-name` in `metadata.json`. Do not add a
`version` field: extensions.gnome.org sets it.

## First upload

1. Sign in on <https://extensions.gnome.org> (create an account if needed).
2. Open <https://extensions.gnome.org/upload/>, choose the zip, accept the
   license terms (GPL-2.0-or-later) and send it.
3. The extension waits for a review by a volunteer. The review comments
   arrive by email and on the page of the extension
   (<https://extensions.gnome.org/review/>). Answer there.
4. Once accepted, the extension can be installed from the website and from
   the Extension Manager app.

## Icon and screenshot

extensions.gnome.org does not read them from the zip: upload them on the page
of the extension once it exists.

- **Icon**: `docs/icon.png` (256 × 256, rendered from `docs/icon.svg`). The
  top-bar icon in the zip stays `icons/ha-companion-symbolic.svg`.
- **Screenshot**: `docs/menu.png` (top bar and menu). `docs/card.png` (card
  opened by a rule) is a good alternative.

## Notes for the reviewer

These can be pasted in the review discussion if questions come up:

- **unlock-dialog session mode**: the optional "Sensors of the computer"
  report to the user's Home Assistant that the screen is locked, and must keep
  the connection on the lock screen to do so. On the lock screen the indicator
  is hidden and the keyboard shortcuts are not active (`Shell.ActionMode`
  NORMAL and OVERVIEW only). The reason is also written above `disable()` in
  `extension.js`.
- **Network**: the extension only connects to the Home Assistant server set
  by the user (WebSocket and HTTP API, with the user's token). Registration as
  a mobile app device is off by default.
- **Keyring**: the access token is stored with libsecret; it falls back to
  GSettings only when no keyring is available.
- **Keyboard shortcuts**: bound with `Main.wm.addKeybinding` to the
  `shortcut-1` … `shortcut-10` keys, only for the slots that have an action,
  and removed in `disable()`.
- **Material Design icons**: `icons/mdi/mdi.json` holds the paths of the
  Pictogrammers icons (Apache 2.0, license in `icons/mdi/LICENSE`). It is
  read when an `mdi:` icon is needed and freed after a minute; the
  icons used are written as SVG files in the user cache directory.
- **No external programs**: nothing is spawned; there is no binary in the
  package.
- Every signal, timeout, keybinding and object created in `enable()` is
  removed or destroyed in `disable()`.

## Updates

Bump `version-name`, run `make test` and `make pack`, then upload the new
zip from the same upload page. Each version goes through review again.

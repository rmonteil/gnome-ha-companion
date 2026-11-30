# SPDX-License-Identifier: GPL-2.0-or-later

UUID := ha-companion@rmonteil.github.io
DOMAIN := $(UUID)
BUILD_DIR := build
SOURCES := extension.js indicator.js notifier.js prefs.js prefsLayout.js prefsRules.js prefsEditors.js prefsShortcuts.js prefsCompletion.js iconPicker.js lib/*.js


.PHONY: all schemas pot pack install uninstall test lint clean

all: schemas

schemas:
	glib-compile-schemas --strict schemas

pot:
	xgettext --from-code=UTF-8 --language=JavaScript --keyword=_ \
		--package-name=ha-companion --output=po/$(DOMAIN).pot $(SOURCES)
	for po in po/*.po; do msgmerge --quiet --update --backup=none $$po po/$(DOMAIN).pot; done

pack:
	mkdir -p $(BUILD_DIR)
	gnome-extensions pack --force --out-dir=$(BUILD_DIR) \
		--extra-source=indicator.js \
		--extra-source=notifier.js \
		--extra-source=iconPicker.js \
		--extra-source=prefsEditors.js \
		--extra-source=prefsShortcuts.js \
		--extra-source=prefsLayout.js \
		--extra-source=prefsRules.js \
		--extra-source=prefsCompletion.js \
		--extra-source=lib \
		--extra-source=icons \
		--extra-source=LICENSE \
		--podir=po \
		--schema=schemas/org.gnome.shell.extensions.ha-companion.gschema.xml \
		.

install: pack
	gnome-extensions install --force $(BUILD_DIR)/$(UUID).shell-extension.zip
	@echo "Log out and back in (Wayland) or press Alt+F2 then r (X11), then run:"
	@echo "  gnome-extensions enable $(UUID)"

uninstall:
	gnome-extensions uninstall $(UUID)

test:
	glib-compile-schemas --strict --dry-run schemas
	gjs -m tests/testLib.js

clean:
	rm -rf $(BUILD_DIR) schemas/gschemas.compiled

// SPDX-License-Identifier: GPL-2.0-or-later
//
// Rules and card of an entity in the preferences: the list of rules of the
// entity page, the page of a rule and the page of the card.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    addConditionTreeRows, button, colorChooser, conditionsText, effectLabels, toHex, toRgba,
} from './prefsEditors.js';
import {applyEntryRow, completeEntities} from './prefsCompletion.js';
import {
    DEFAULT_CARD_WIDTH, DEFAULT_GRAPH_HOURS, MAX_CARD_WIDTH, MAX_GRAPH_HOURS, MIN_CARD_WIDTH,
    getCard, isEntityId,
} from './lib/card.js';
import {
    DEFAULT_EFFECT_COLOR, DEFAULT_EFFECT_DURATION, EFFECTS, EFFECT_PRESETS, MAX_EFFECT_DURATION,
} from './lib/effects.js';
import {fmt, getEntityName} from './lib/entities.js';
import {MAX_RULE_SECONDS, PLACED_ACTIONS, PLACES, getRules} from './lib/rules.js';
import {
    DEFAULT_SOUND, desktopSoundTheme, isSoundFile, listThemeSounds, soundLabel as fileSoundLabel,
} from './lib/sounds.js';

const escape = text => GLib.markup_escape_text(text ?? '', -1);

function navigationRow(title, subtitle, callback, suffixes = []) {
    const row = new Adw.ActionRow({
        title: escape(title),
        subtitle: escape(subtitle),
        activatable: true,
    });
    suffixes.forEach(widget => row.add_suffix(widget));
    row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
    row.connect('activated', callback);
    return row;
}

function makeGroup(rows, props = {}) {
    const group = new Adw.PreferencesGroup(props);
    rows.forEach(row => group.add(row));
    return group;
}

function secondsRow(title, subtitle, value, lower, onChange) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({
            lower, upper: MAX_RULE_SECONDS, step_increment: 5, page_increment: 60, value,
        }),
    });
    row.connect('notify::value', () => onChange(Math.round(row.value)));
    return row;
}

/** An action of a rule, with its place when it applies in one only. */
function withPlace(rule, action, text) {
    const places = rule.where?.[action] ?? PLACES;
    if (places.length === PLACES.length)
        return text;
    if (!places.length)
        return fmt(_('%s (nowhere)'), text);
    return places[0] === 'panel' ? fmt(_('%s (top bar)'), text) : fmt(_('%s (menu)'), text);
}

/** Names of the sounds of the freedesktop theme, which most themes keep. */
function knownSoundNames() {
    return {
        'alarm-clock-elapsed': _('Alarm clock'),
        'audio-volume-change': _('Volume change'),
        'battery-low': _('Battery low'),
        'bell': _('Bell'),
        'camera-shutter': _('Camera shutter'),
        'complete': _('Complete'),
        'device-added': _('Device added'),
        'device-removed': _('Device removed'),
        'dialog-error': _('Error'),
        'dialog-information': _('Information'),
        'dialog-question': _('Question'),
        'dialog-warning': _('Warning'),
        'message': _('Message'),
        'message-new-email': _('New email'),
        'message-new-instant': _('New message'),
        'network-connectivity-established': _('Network connected'),
        'network-connectivity-lost': _('Network lost'),
        'phone-incoming-call': _('Incoming call'),
        'phone-outgoing-busy': _('Busy line'),
        'phone-outgoing-calling': _('Outgoing call'),
        'power-plug': _('Power plugged in'),
        'power-unplug': _('Power unplugged'),
        'screen-capture': _('Screenshot'),
        'service-login': _('Login'),
        'service-logout': _('Logout'),
        'suspend-error': _('Suspend error'),
        'system-ready': _('System ready'),
        'trash-empty': _('Empty trash'),
        'window-attention': _('Attention'),
        'window-question': _('Window question'),
    };
}

/** A readable, translated name of a sound. */
function soundLabel(sound) {
    return (!isSoundFile(sound) && knownSoundNames()[sound]) || fileSoundLabel(sound);
}

function effectName(effect) {
    const types = ['', ...EFFECTS];
    return effectLabels()[types.indexOf(effect.type)] ?? effect.type;
}

/**
 * One line describing the actions of a rule.
 *
 * @param {object} rule normalized
 * @returns {string}
 */
export function ruleActionsText(rule) {
    const parts = [];
    if (rule.show !== undefined)
        parts.push(withPlace(rule, 'show', rule.show ? fmt(_('shown %d s'), rule.show) : _('shown')));
    if (rule.effect)
        parts.push(effectName(rule.effect).toLowerCase());
    if (rule.color)
        parts.push(withPlace(rule, 'color', _('color')));
    if (rule.text !== undefined)
        parts.push(withPlace(rule, 'text', fmt(_('text “%s”'), rule.text)));
    if (rule.card !== undefined)
        parts.push(rule.card ? fmt(_('opens the card %d s'), rule.card) : _('opens the card'));
    if (rule.notify)
        parts.push(_('notification'));
    if (rule.sound)
        parts.push(fmt(_('sound “%s”'), soundLabel(rule.sound)));
    if (!parts.length)
        return _('Does nothing yet');
    const text = parts.join(' · ');
    return text[0].toUpperCase() + text.slice(1);
}

export class EntityRules {
    /**
     * @param {object} prefs - settings, layout, states, services,
     *   getOverrides(), setOverride(id, field, value), pushLivePage(getTitle, build),
     *   entityName(id), editorContext()
     */
    constructor(prefs) {
        this._prefs = prefs;
    }

    _rules(entityId) {
        return getRules(this._prefs.getOverrides()[entityId], entityId);
    }

    _saveRules(entityId, rules) {
        this._prefs.setOverride(entityId, 'rules', rules.length ? rules : null);
    }

    _nameOf(id) {
        return getEntityName(id, this._prefs.states.get(id), this._prefs.getOverrides());
    }

    // --- Group of the entity page ---------------------------------------------

    /** The "Rules" group of the page of an entity. */
    rulesGroup(entityId, refill) {
        const group = new Adw.PreferencesGroup({
            title: _('Rules'),
            description: _('When their conditions are met, they change the color, the text or the visibility, play an effect or a sound, open the card or notify. From top to bottom: the highest rule wins.'),
        });
        const rules = this._rules(entityId);
        rules.forEach((rule, index) => {
            const row = navigationRow(conditionsText(rule, entityId, id => this._nameOf(id)),
                ruleActionsText(rule), () => this.openRulePage(entityId, index));
            row.add_prefix(new Gtk.Image({
                icon_name: 'list-drag-handle-symbolic',
                css_classes: ['dim-label'],
                tooltip_text: _('Drag to change the order, or press Alt+Up and Alt+Down'),
            }));
            this._makeMovable(row, entityId, index, refill);
            group.add(row);
        });
        const addRow = new Adw.ActionRow({title: escape(_('Add a rule')), activatable: true});
        addRow.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
        addRow.connect('activated', () => {
            const list = this._rules(entityId);
            list.push({
                match: 'all',
                conditions: [{entity: entityId, op: 'eq', value: this._prefs.states.get(entityId)?.state ?? 'on'}],
            });
            this._saveRules(entityId, list);
            this.openRulePage(entityId, list.length - 1);
        });
        group.add(addRow);
        return group;
    }

    _move(entityId, from, to) {
        const rules = this._rules(entityId);
        if (to < 0 || to >= rules.length || from === to)
            return;
        const [rule] = rules.splice(from, 1);
        rules.splice(to, 0, rule);
        this._saveRules(entityId, rules);
    }

    /** Reordering by drag and drop, and with Alt+Up and Alt+Down. */
    _makeMovable(row, entityId, index, refill) {
        row._ruleIndex = index;
        const source = new Gtk.DragSource({actions: Gdk.DragAction.MOVE});
        source.connect('prepare', () => Gdk.ContentProvider.new_for_value(row));
        source.connect('drag-begin', () => row.add_css_class('ha-dragged'));
        source.connect('drag-end', () => row.remove_css_class('ha-dragged'));
        row.add_controller(source);
        const target = Gtk.DropTarget.new(Gtk.ListBoxRow, Gdk.DragAction.MOVE);
        target.connect('drop', (_t, dropped) => {
            if (dropped?._ruleIndex === undefined)
                return false;
            this._move(entityId, dropped._ruleIndex, index);
            refill();
            return true;
        });
        row.add_controller(target);
        const keys = new Gtk.EventControllerKey();
        keys.connect('key-pressed', (_c, keyval, _code, mods) => {
            if (!(mods & Gdk.ModifierType.ALT_MASK))
                return false;
            const to = keyval === Gdk.KEY_Up ? index - 1 : keyval === Gdk.KEY_Down ? index + 1 : null;
            if (to === null)
                return false;
            this._move(entityId, index, to);
            refill();
            return true;
        });
        row.add_controller(keys);
    }

    // --- Page of a rule ---------------------------------------------------------

    openRulePage(entityId, index) {
        const prefs = this._prefs;
        const title = () => fmt(_('Rule · %s'), prefs.entityName(entityId));
        prefs.pushLivePage(title, refill => {
            const rules = this._rules(entityId);
            const rule = rules[index];
            if (!rule)
                return [];
            const save = (rebuild = false) => {
                const list = this._rules(entityId);
                list[index] = rule;
                this._saveRules(entityId, list);
                if (rebuild)
                    refill();
            };
            const set = (field, value, rebuild = false) => {
                if (value === undefined) {
                    delete rule[field];
                    delete rule.where?.[field];
                } else {
                    rule[field] = value;
                }
                save(rebuild);
            };

            // Top bar and menu toggles of an action that applies in a place.
            const placeToggles = field => {
                const box = new Gtk.Box({css_classes: ['linked'], valign: Gtk.Align.CENTER});
                const current = () => rule.where?.[field] ?? [...PLACES];
                for (const [place, label] of [['panel', _('Top Bar')], ['menu', _('Menu')]]) {
                    const toggle = new Gtk.ToggleButton({
                        label,
                        active: current().includes(place),
                        tooltip_text: place === 'panel' ? _('Applies in the top bar')
                            : _('Applies in the menu'),
                    });
                    toggle.connect('toggled', () => {
                        const places = PLACES.filter(p =>
                            p === place ? toggle.active : current().includes(p));
                        // At least one place.
                        if (!places.length) {
                            toggle.active = true;
                            return;
                        }
                        rule.where = {...rule.where, [field]: places};
                        save();
                    });
                    box.append(toggle);
                }
                return box;
            };

            // --- When -----------------------------------------------------------
            const when = new Adw.PreferencesGroup({
                title: _('When'),
                description: _('“changes” is met at each change of the value: it plays an effect or a sound, or opens the card, every time.'),
            });
            addConditionTreeRows(prefs.editorContext(), when, rule, tree => {
                rule.match = tree.match;
                rule.conditions = tree.conditions;
                save();
            }, entityId);

            // --- Then -----------------------------------------------------------
            const then = new Adw.PreferencesGroup({
                title: _('Then'),
                description: _('The display, the color and the text apply in the top bar, in the menu or in both.'),
            });
            const expander = (field, rowTitle, subtitle, enabledValue, build) => {
                const row = new Adw.ExpanderRow({
                    title: rowTitle,
                    subtitle,
                    show_enable_switch: true,
                    enable_expansion: rule[field] !== undefined,
                    expanded: false,
                });
                row.connect('notify::enable-expansion', () => {
                    const on = row.enable_expansion;
                    if (on === (rule[field] !== undefined))
                        return;
                    set(field, on ? enabledValue() : undefined, true);
                });
                if (rule[field] !== undefined) {
                    if (PLACED_ACTIONS.includes(field))
                        row.add_suffix(placeToggles(field));
                    build(row);
                }
                then.add(row);
                return row;
            };

            expander('show', _('Show the entity'),
                _('For entities shown “when a rule shows them”'), () => 0, row => {
                    row.add_row(secondsRow(_('Seconds'),
                        _('0: as long as the rule is met'), rule.show, 0, v => set('show', v)));
                });

            expander('effect', _('Effect in the top bar'), rule.effect ? effectName(rule.effect) : '',
                () => ({type: 'blink', color: '#e01b24', duration: DEFAULT_EFFECT_DURATION}), row => {
                    const presetNames = {
                        alert: _('Alert: red blink until the menu is opened'),
                        motion: _('Motion: orange heartbeat for 10 s'),
                        info: _('Info: blue breathing for 5 s'),
                        subtle: _('Subtle: grey background for 3 s'),
                    };
                    const presetRow = new Adw.ComboRow({
                        title: _('Preset'),
                        model: Gtk.StringList.new([_('Choose…'), ...EFFECT_PRESETS.map(p => presetNames[p.id])]),
                        selected: 0,
                    });
                    presetRow.connect('notify::selected', () => {
                        const preset = EFFECT_PRESETS[presetRow.selected - 1];
                        if (preset) {
                            set('effect', {type: preset.changeEffect, color: preset.effectColor,
                                duration: preset.effectDuration}, true);
                        }
                    });
                    row.add_row(presetRow);
                    const types = ['', ...EFFECTS];
                    const typeRow = new Adw.ComboRow({
                        title: _('Effect'),
                        subtitle: _('“No effect” stops the effects of the rules below'),
                        model: Gtk.StringList.new(effectLabels()),
                        selected: Math.max(0, types.indexOf(rule.effect.type)),
                    });
                    typeRow.connect('notify::selected', () =>
                        set('effect', {...rule.effect, type: types[typeRow.selected] ?? ''}, true));
                    row.add_row(typeRow);
                    if (!rule.effect.type)
                        return;
                    const colorRow = new Adw.ActionRow({title: _('Color')});
                    const colorButton = new Gtk.ColorDialogButton({
                        dialog: new Gtk.ColorDialog({with_alpha: false, modal: true}),
                        rgba: toRgba(rule.effect.color ?? DEFAULT_EFFECT_COLOR),
                        valign: Gtk.Align.CENTER,
                    });
                    colorButton.connect('notify::rgba', () =>
                        set('effect', {...rule.effect, color: toHex(colorButton.rgba)}));
                    colorRow.add_suffix(colorButton);
                    colorRow.activatable_widget = colorButton;
                    row.add_row(colorRow);
                    const durationRow = new Adw.SpinRow({
                        title: _('Duration'),
                        subtitle: _('In seconds, 0 to keep it until the menu is opened'),
                        adjustment: new Gtk.Adjustment({
                            lower: 0, upper: MAX_EFFECT_DURATION, step_increment: 1, page_increment: 10,
                            value: rule.effect.duration ?? DEFAULT_EFFECT_DURATION,
                        }),
                    });
                    durationRow.connect('notify::value', () =>
                        set('effect', {...rule.effect, duration: Math.round(durationRow.value)}));
                    row.add_row(durationRow);
                });

            expander('color', _('Color'), _('Of the icon and of the text'),
                () => ({icon: '#e01b24', text: ''}), row => {
                    const colorRow = new Adw.ActionRow({title: _('Colors')});
                    const box_ = new Gtk.Box({spacing: 12, valign: Gtk.Align.CENTER});
                    box_.append(colorChooser(_('Icon'), rule.color.icon,
                        value => set('color', {...rule.color, icon: value})));
                    box_.append(colorChooser(_('Text'), rule.color.text,
                        value => set('color', {...rule.color, text: value})));
                    colorRow.add_suffix(box_);
                    row.add_row(colorRow);
                });

            expander('text', _('Text'), _('Replaces the state shown'), () => '', row => {
                const textRow = new Adw.EntryRow({
                    title: _('Text, can use {value}, {state} and {unit}'),
                    text: rule.text,
                    show_apply_button: true,
                });
                textRow.connect('apply', () => set('text', textRow.text));
                row.add_row(textRow);
            });

            expander('card', _('Open the card'),
                _('The window of the entity, under it in the top bar'), () => 30, row => {
                    row.add_row(secondsRow(_('Seconds'), _('0: until it is closed'),
                        rule.card, 0, v => set('card', v)));
                    row.add_row(navigationRow(_('Content of the card'), '',
                        () => this.openCardPage(entityId)));
                });

            const notifyRow = new Adw.SwitchRow({
                title: _('Notification'),
                subtitle: _('On the desktop, with the states of the entities of the conditions'),
                active: Boolean(rule.notify),
            });
            notifyRow.connect('notify::active', () => set('notify', notifyRow.active || undefined));
            then.add(notifyRow);

            const themeSounds = listThemeSounds(desktopSoundTheme());
            const firstSound = () => themeSounds.includes(DEFAULT_SOUND) ? DEFAULT_SOUND
                : themeSounds[0] ?? 'bell';
            expander('sound', _('Sound'), rule.sound ? soundLabel(rule.sound) : '', firstSound, row => {
                this._addSoundRows(row, rule, value => set('sound', value, true), themeSounds,
                    () => prefs.settings.set_string('effect-preview',
                        `${entityId}|${Date.now()}|${index}|sound`));
            });

            // --- Buttons --------------------------------------------------------
            const buttons = new Gtk.Box({spacing: 12, halign: Gtk.Align.CENTER});
            const tryButton = new Gtk.Button({
                label: _('Try'),
                css_classes: ['pill'],
                tooltip_text: _('Plays the effect and the sound, and opens the card of this rule'),
            });
            tryButton.connect('clicked', () => prefs.settings.set_string('effect-preview',
                `${entityId}|${Date.now()}|${index}`));
            const removeButton = new Gtk.Button({
                label: _('Remove the Rule'),
                css_classes: ['pill', 'destructive-action'],
            });
            removeButton.connect('clicked', () => {
                const list = this._rules(entityId);
                const [removed] = list.splice(index, 1);
                this._saveRules(entityId, list);
                prefs.layout.pop();
                prefs.layout.toast(_('Rule removed'), {
                    button: _('Undo'),
                    onClicked: () => {
                        const now = this._rules(entityId);
                        now.splice(Math.min(index, now.length), 0, removed);
                        this._saveRules(entityId, now);
                    },
                });
            });
            buttons.append(tryButton);
            buttons.append(removeButton);

            return [when, then, makeGroup([buttons])];
        });
    }

    /**
     * Rows choosing the sound of a rule: a sound of the desktop theme or a
     * file, and a button to listen to it.
     */
    _addSoundRows(row, rule, onChange, themeSounds, listen) {
        const names = [...themeSounds].sort((a, b) => soundLabel(a).localeCompare(soundLabel(b)));
        const custom = isSoundFile(rule.sound);
        // A sound of another theme stays selectable.
        if (!custom && !names.includes(rule.sound))
            names.unshift(rule.sound);
        const soundRow = new Adw.ComboRow({
            title: _('Sound to play'),
            subtitle: _('From the sound theme of the desktop, or a file'),
            model: Gtk.StringList.new([...names.map(soundLabel), _('Sound file…')]),
            selected: custom ? names.length : names.indexOf(rule.sound),
            enable_search: true,
        });
        const listenButton = new Gtk.Button({
            icon_name: 'media-playback-start-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: _('Listen'),
        });
        listenButton.connect('clicked', listen);
        soundRow.add_suffix(listenButton);

        const chooseFile = () => {
            const filter = new Gtk.FileFilter({name: _('Sounds')});
            filter.add_mime_type('audio/*');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            const dialog = new Gtk.FileDialog({title: _('Choose a Sound'), modal: true, filters});
            dialog.open(row.get_root(), null, (_d, result) => {
                try {
                    const path = dialog.open_finish(result)?.get_path();
                    if (path)
                        onChange(path);
                } catch {
                    // Cancelled: back to the sound chosen before.
                    if (!isSoundFile(rule.sound))
                        soundRow.selected = names.indexOf(rule.sound);
                }
            });
        };
        soundRow.connect('notify::selected', () => {
            if (soundRow.selected < names.length) {
                if (names[soundRow.selected] !== rule.sound)
                    onChange(names[soundRow.selected]);
            } else if (!isSoundFile(rule.sound)) {
                chooseFile();
            }
        });
        row.add_row(soundRow);

        if (custom) {
            const fileRow = new Adw.ActionRow({
                title: _('File'),
                subtitle: escape(rule.sound),
                subtitle_lines: 2,
            });
            const fileButton = new Gtk.Button({label: _('Choose…'), valign: Gtk.Align.CENTER});
            fileButton.connect('clicked', chooseFile);
            fileRow.add_suffix(fileButton);
            row.add_row(fileRow);
        }
    }

    // --- Page of the card -------------------------------------------------------

    _card(entityId) {
        return getCard(this._prefs.getOverrides()[entityId], entityId,
            this._prefs.states.get(entityId));
    }

    _saveCard(entityId, card) {
        // A card that is not set up keeps following the default content.
        const current = this._card(entityId);
        const sameBlocks = JSON.stringify(card.blocks) === JSON.stringify(current.blocks);
        this._prefs.setOverride(entityId, 'card', !current.custom && sameBlocks
            ? {width: card.width} : {width: card.width, blocks: card.blocks});
    }

    /** One line describing the card of an entity. */
    cardSummary(entityId) {
        const card = this._card(entityId);
        const text = card.blocks.map(block => this._blockText(block).title).join(' · ');
        return card.custom ? text : fmt(_('Default: %s'), text);
    }

    _blockText(block) {
        switch (block.type) {
        case 'camera':
            return {title: _('Camera'), subtitle: this._nameOf(block.entity), icon: 'camera-web-symbolic'};
        case 'graph':
            return {
                title: _('Graph'),
                subtitle: fmt(_('%s · %d h'), this._nameOf(block.entity), block.hours),
                icon: 'applications-graphics-symbolic',
            };
        case 'attributes':
            return {title: _('State and attributes'), subtitle: this._nameOf(block.entity),
                icon: 'dialog-information-symbolic'};
        default:
            return {
                title: _('Entities'),
                subtitle: block.entities.map(id => this._nameOf(id)).join(', '),
                icon: 'view-list-symbolic',
            };
        }
    }

    openCardPage(entityId) {
        const prefs = this._prefs;
        prefs.pushLivePage(() => fmt(_('Card · %s'), prefs.entityName(entityId)), refill => {
            const card = this._card(entityId);
            const save = (rebuild = true) => {
                this._saveCard(entityId, card);
                if (rebuild)
                    refill();
            };

            const blocks = new Adw.PreferencesGroup({
                title: _('Content'),
                description: card.custom
                    ? _('The blocks of the card, from top to bottom.')
                    : _('Not set up yet: the card shows these blocks. Change them to set it up.'),
            });
            card.blocks.forEach((block, index) => {
                const text = this._blockText(block);
                const up = button('go-up-symbolic', _('Move up'), () => {
                    card.blocks.splice(index - 1, 0, ...card.blocks.splice(index, 1));
                    save();
                });
                up.sensitive = index > 0;
                const remove = button('user-trash-symbolic', _('Remove'), () => {
                    card.blocks.splice(index, 1);
                    // An empty card shows the default blocks.
                    if (card.blocks.length) {
                        save();
                    } else {
                        prefs.setOverride(entityId, 'card', null);
                        refill();
                    }
                });
                const row = navigationRow(text.title, text.subtitle,
                    () => this._openBlockPage(entityId, index), [up, remove]);
                row.add_prefix(new Gtk.Image({icon_name: text.icon}));
                blocks.add(row);
            });

            // Add a block.
            const addRow = new Adw.ComboRow({
                title: _('Add a block'),
                model: Gtk.StringList.new([_('Choose…'), _('Camera'), _('Graph'), _('Entities'),
                    _('State and attributes')]),
                selected: 0,
            });
            addRow.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
            addRow.connect('notify::selected', () => {
                const camera = [...prefs.states.keys()].find(id => id.startsWith('camera.')) ?? entityId;
                const block = [null,
                    {type: 'camera', entity: entityId.startsWith('camera.') ? entityId : camera},
                    {type: 'graph', entity: entityId, hours: DEFAULT_GRAPH_HOURS},
                    {type: 'entities', entities: [entityId]},
                    {type: 'attributes', entity: entityId},
                ][addRow.selected];
                if (!block)
                    return;
                card.blocks.push(block);
                save(false);
                this._openBlockPage(entityId, card.blocks.length - 1);
            });
            blocks.add(addRow);

            const widthRow = new Adw.SpinRow({
                title: _('Width'),
                subtitle: _('In pixels'),
                adjustment: new Gtk.Adjustment({
                    lower: MIN_CARD_WIDTH, upper: MAX_CARD_WIDTH, step_increment: 20,
                    page_increment: 100, value: card.width ?? DEFAULT_CARD_WIDTH,
                }),
            });
            widthRow.connect('notify::value', () => {
                card.width = Math.round(widthRow.value);
                save(false);
            });

            const openRow = new Adw.ActionRow({
                title: _('Open it'),
                subtitle: _('With a rule (“Open the card”), or with a click: set “Open its card” as action on click'),
            });
            return [blocks, makeGroup([widthRow], {title: _('Options')}), makeGroup([openRow])];
        });
    }

    _openBlockPage(entityId, index) {
        const prefs = this._prefs;
        prefs.pushLivePage(() => fmt(_('Block · %s'), prefs.entityName(entityId)), refill => {
            const card = this._card(entityId);
            const block = card.blocks[index];
            if (!block)
                return [];
            const save = () => this._saveCard(entityId, card);
            const ctx = prefs.editorContext();
            const group = new Adw.PreferencesGroup({title: this._blockText(block).title});

            if (block.type === 'entities') {
                block.entities.forEach((id, i) => {
                    const row = new Adw.ActionRow({title: escape(this._nameOf(id)), subtitle: escape(id)});
                    row.add_suffix(button('user-trash-symbolic', _('Remove'), () => {
                        block.entities.splice(i, 1);
                        if (!block.entities.length)
                            block.entities.push(entityId);
                        save();
                        refill();
                    }));
                    group.add(row);
                });
                const addRow = new Adw.EntryRow({title: _('Add an entity'), show_apply_button: true});
                addRow.connect('apply', () => {
                    const id = addRow.text.trim();
                    if (!isEntityId(id)) {
                        ctx.toast?.(fmt(_('Not an entity id: %s'), id));
                    } else if (!block.entities.includes(id)) {
                        block.entities.push(id);
                        save();
                        refill();
                    }
                });
                completeEntities(addRow, ctx, {onPick: () => applyEntryRow(addRow)});
                group.add(addRow);
                return [group];
            }

            const entityRow = new Adw.EntryRow({
                title: _('Entity'),
                text: block.entity,
                show_apply_button: true,
            });
            entityRow.connect('apply', () => {
                const id = entityRow.text.trim();
                if (isEntityId(id)) {
                    block.entity = id;
                    save();
                } else {
                    ctx.toast?.(fmt(_('Not an entity id: %s'), id));
                }
            });
            completeEntities(entityRow, ctx, {onPick: () => applyEntryRow(entityRow)});
            group.add(entityRow);
            if (block.type === 'graph') {
                const hoursRow = new Adw.SpinRow({
                    title: _('Hours'),
                    adjustment: new Gtk.Adjustment({
                        lower: 1, upper: MAX_GRAPH_HOURS, step_increment: 1, page_increment: 24,
                        value: block.hours,
                    }),
                });
                hoursRow.connect('notify::value', () => {
                    block.hours = Math.round(hoursRow.value);
                    save();
                });
                group.add(hoursRow);
                group.description = _('On/off states are drawn as steps.');
            }
            return [group];
        });
    }
}

// SPDX-License-Identifier: GPL-2.0-or-later
//
// Helpers to display Home Assistant entities: names, translated states,
// number formatting, icons and the action triggered by a click.

import Gio from 'gi://Gio';

import {OPERATORS, evaluateCondition} from './conditions.js';
import {getMdiIcon, isMdiName} from './mdi.js';

let _ = s => s;

/**
 * Sets the gettext function used for the strings of this module (the
 * extension and the preferences window use different gettext helpers).
 *
 * @param {Function} gettext
 */
export function setGettext(gettext) {
    _ = gettext;
}

/**
 * Replaces the %s and %d placeholders of a (translated) string, in order.
 * String.prototype.format() only exists inside GNOME Shell, not in the
 * preferences process.
 *
 * @param {string} template
 * @param {...any} args
 * @returns {string}
 */
export function fmt(template, ...args) {
    let i = 0;
    return template.replace(/%[sd]/g, () => String(args[i++] ?? ''));
}

export function getDomain(entityId) {
    return entityId.split('.', 1)[0];
}

/** Parses the entity-overrides setting. */
export function parseOverrides(json) {
    try {
        const value = JSON.parse(json);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
}

export function getEntityName(entityId, entity, overrides = {}) {
    return overrides[entityId]?.name?.trim() ||
        entity?.attributes?.friendly_name ||
        entityId;
}

export function getDomainName(domain) {
    const names = {
        alarm_control_panel: _('Alarm panels'),
        automation: _('Automations'),
        binary_sensor: _('Binary sensors'),
        button: _('Buttons'),
        calendar: _('Calendars'),
        camera: _('Cameras'),
        climate: _('Climate'),
        cover: _('Covers'),
        device_tracker: _('Device trackers'),
        event: _('Events'),
        fan: _('Fans'),
        humidifier: _('Humidifiers'),
        image: _('Images'),
        input_boolean: _('Input booleans'),
        input_button: _('Input buttons'),
        input_datetime: _('Input date/time'),
        input_number: _('Input numbers'),
        input_select: _('Input selects'),
        input_text: _('Input texts'),
        light: _('Lights'),
        lock: _('Locks'),
        media_player: _('Media players'),
        number: _('Numbers'),
        person: _('People'),
        remote: _('Remotes'),
        scene: _('Scenes'),
        script: _('Scripts'),
        select: _('Selects'),
        sensor: _('Sensors'),
        siren: _('Sirens'),
        sun: _('Sun'),
        switch: _('Switches'),
        timer: _('Timers'),
        update: _('Updates'),
        vacuum: _('Vacuums'),
        valve: _('Valves'),
        water_heater: _('Water heaters'),
        weather: _('Weather'),
        zone: _('Zones'),
    };
    return names[domain] ?? domain.replace(/_/g, ' ')
        .replace(/^./, c => c.toUpperCase());
}

function translateState(domain, state, deviceClass) {
    const common = {
        unavailable: _('Unavailable'),
        unknown: _('Unknown'),
    };
    if (state in common)
        return common[state];

    if (domain === 'binary_sensor') {
        const on = state === 'on';
        if (state !== 'on' && state !== 'off')
            return state;
        switch (deviceClass) {
        case 'door':
        case 'garage_door':
        case 'opening':
        case 'window':
            return on ? _('Open') : _('Closed');
        case 'motion':
        case 'occupancy':
        case 'presence':
        case 'sound':
        case 'vibration':
        case 'gas':
        case 'smoke':
        case 'carbon_monoxide':
        case 'tamper':
            return on ? _('Detected') : _('Clear');
        case 'moisture':
            return on ? _('Wet') : _('Dry');
        case 'battery':
            return on ? _('Low') : _('Normal');
        case 'battery_charging':
            return on ? _('Charging') : _('Not charging');
        case 'connectivity':
            return on ? _('Connected') : _('Disconnected');
        case 'lock':
            return on ? _('Unlocked') : _('Locked');
        case 'plug':
            return on ? _('Plugged in') : _('Unplugged');
        case 'problem':
            return on ? _('Problem') : _('OK');
        case 'safety':
            return on ? _('Unsafe') : _('Safe');
        case 'running':
            return on ? _('Running') : _('Not running');
        case 'update':
            return on ? _('Update available') : _('Up to date');
        default:
            return on ? _('On') : _('Off');
        }
    }

    const states = {
        on: _('On'),
        off: _('Off'),
        open: _('Open'),
        opening: _('Opening'),
        closed: _('Closed'),
        closing: _('Closing'),
        stopped: _('Stopped'),
        locked: _('Locked'),
        unlocked: _('Unlocked'),
        locking: _('Locking'),
        unlocking: _('Unlocking'),
        jammed: _('Jammed'),
        home: _('Home'),
        not_home: _('Away'),
        playing: _('Playing'),
        paused: _('Paused'),
        idle: _('Idle'),
        standby: _('Standby'),
        buffering: _('Buffering'),
        heat: _('Heat'),
        cool: _('Cool'),
        heat_cool: _('Heat/Cool'),
        auto: _('Auto'),
        dry: _('Dry'),
        fan_only: _('Fan only'),
        cleaning: _('Cleaning'),
        docked: _('Docked'),
        returning: _('Returning'),
        error: _('Error'),
        active: _('Active'),
        armed_away: _('Armed away'),
        armed_home: _('Armed home'),
        armed_night: _('Armed night'),
        armed_vacation: _('Armed vacation'),
        armed_custom_bypass: _('Armed custom bypass'),
        disarmed: _('Disarmed'),
        arming: _('Arming'),
        disarming: _('Disarming'),
        pending: _('Pending'),
        triggered: _('Triggered'),
        above_horizon: _('Above horizon'),
        below_horizon: _('Below horizon'),
        sunny: _('Sunny'),
        'clear-night': _('Clear night'),
        cloudy: _('Cloudy'),
        partlycloudy: _('Partly cloudy'),
        rainy: _('Rainy'),
        pouring: _('Pouring'),
        snowy: _('Snowy'),
        'snowy-rainy': _('Snowy, rainy'),
        fog: _('Fog'),
        hail: _('Hail'),
        lightning: _('Lightning'),
        'lightning-rainy': _('Lightning, rainy'),
        windy: _('Windy'),
        'windy-variant': _('Windy'),
        exceptional: _('Exceptional'),
    };
    return states[state] ?? state;
}

const numberFormats = new Map();

function formatNumber(raw, decimals) {
    const value = Number(raw);
    let digits = decimals;
    if (digits < 0)
        digits = Math.min((raw.split('.')[1] ?? '').length, 20);
    let format = numberFormats.get(digits);
    if (!format) {
        format = new Intl.NumberFormat(undefined, {
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
        });
        numberFormats.set(digits, format);
    }
    return format.format(value);
}

/**
 * The internal error codes of the client and of the settings file, in
 * words; other messages are returned as they are.
 *
 * @param {string} message
 * @returns {string}
 */
export function describeError(message) {
    switch (message) {
    case 'not-connected':
        return _('not connected to Home Assistant');
    case 'timeout':
        return _('no answer');
    case 'not-configured':
        return _('the connection is not set up');
    case 'invalid-url':
        return _('invalid URL');
    case 'auth-invalid':
        return _('invalid access token');
    case 'not a JSON file':
        return _('not a JSON file');
    case 'not a settings file of this extension':
        return _('not a settings file of this extension');
    default:
        return message;
    }
}

// Creating a formatter is slow: they are kept.
let timeFormat = null, dateFormat = null, relativeFormat = null;

function formatTimestamp(raw) {
    const date = new Date(raw);
    if (Number.isNaN(date.getTime()))
        return raw;
    const sameDay = new Date().toDateString() === date.toDateString();
    timeFormat ??= new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit'});
    dateFormat ??= new Intl.DateTimeFormat(undefined, {
        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });
    return (sameDay ? timeFormat : dateFormat).format(date);
}

/**
 * Formats a relative time ("5 min ago").
 *
 * @param {string} iso
 * @returns {string}
 */
export function formatRelativeTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime()))
        return '';
    const seconds = Math.round((Date.now() - date.getTime()) / 1000);
    relativeFormat ??= new Intl.RelativeTimeFormat(undefined, {numeric: 'auto', style: 'short'});
    const rtf = relativeFormat;
    if (Math.abs(seconds) < 60)
        return rtf.format(-seconds, 'second');
    const minutes = Math.round(seconds / 60);
    if (Math.abs(minutes) < 60)
        return rtf.format(-minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24)
        return rtf.format(-hours, 'hour');
    return rtf.format(-Math.round(hours / 24), 'day');
}

/**
 * @param {object|undefined} entity state object
 * @param {string} entityId
 * @param {object} options
 * @param {number} options.decimals -1 keeps the original precision
 * @returns {{state: string, unit: string, value: string}}
 */
export function formatEntityState(entity, entityId, {decimals = -1, labels = null} = {}) {
    if (!entity)
        return {state: '—', unit: '', value: '—'};

    const domain = getDomain(entityId);
    const raw = String(entity.state ?? '');
    const attributes = entity.attributes ?? {};
    let unit = attributes.unit_of_measurement ?? '';
    let state;

    if (/^-?\d+(\.\d+)?$/.test(raw)) {
        state = formatNumber(raw, decimals);
    } else if ((domain === 'sensor' && attributes.device_class === 'timestamp') ||
               domain === 'input_datetime' || domain === 'button' ||
               domain === 'input_button' || domain === 'scene' ||
               domain === 'event') {
        state = raw === 'unknown' || raw === 'unavailable'
            ? translateState(domain, raw, attributes.device_class)
            : formatTimestamp(raw);
        unit = '';
    } else if (domain === 'climate' && attributes.current_temperature !== undefined) {
        const temperature = formatNumber(String(attributes.current_temperature), decimals);
        state = `${temperature} · ${translateState(domain, raw)}`;
    } else if (domain === 'weather' && attributes.temperature !== undefined) {
        const temperature = formatNumber(String(attributes.temperature), decimals);
        state = `${translateState(domain, raw)} · ${temperature}`;
        unit = attributes.temperature_unit ?? '';
    } else {
        state = translateState(domain, raw, attributes.device_class);
    }

    let value = state;
    if (unit)
        value = unit === '%' ? `${state} %` : `${state} ${unit}`;
    return applyStateLabels(entityId, entity, labels, {state, unit, value});
}

/**
 * Replaces the displayed state with the text of the first label rule met by
 * the raw state of the entity, e.g. {"op": "eq", "value": "on", "text":
 * "Enabled"}. The text can use {value}, {state} and {unit}.
 *
 * @param {string} entityId
 * @param {object} entity
 * @param {object[]} labels the stateLabels of the entity override
 * @param {{state: string, unit: string, value: string}} formatted
 * @returns {{state: string, unit: string, value: string}}
 */
export function applyStateLabels(entityId, entity, labels, formatted) {
    if (!Array.isArray(labels) || !entity)
        return formatted;
    for (const label of labels) {
        if (!label || !OPERATORS.includes(label.op) || typeof label.text !== 'string')
            continue;
        if (!evaluateCondition({entity: entityId, op: label.op, value: label.value},
            () => entity))
            continue;
        const text = applyTemplate(label.text, formatted);
        return {state: text, unit: '', value: text};
    }
    return formatted;
}

/**
 * Applies a template such as "{name}: {value}".
 *
 * @param {string} template
 * @param {object} values
 * @returns {string}
 */
export function applyTemplate(template, values) {
    return (template || '{value}')
        .replace(/\{(\w+)\}/g, (match, key) => key in values ? values[key] : match)
        .trim();
}

const SENSOR_ICONS = {
    temperature: ['temperature-symbolic', 'weather-few-clouds-symbolic'],
    humidity: ['weather-showers-symbolic'],
    moisture: ['weather-showers-symbolic'],
    battery: ['battery-level-80-symbolic', 'battery-good-symbolic'],
    power: ['power-profile-performance-symbolic', 'battery-full-charged-symbolic'],
    energy: ['power-profile-balanced-symbolic', 'battery-full-charged-symbolic'],
    current: ['power-profile-performance-symbolic'],
    voltage: ['power-profile-performance-symbolic'],
    illuminance: ['display-brightness-symbolic'],
    timestamp: ['alarm-symbolic', 'preferences-system-time-symbolic'],
    duration: ['preferences-system-time-symbolic'],
    signal_strength: ['network-wireless-signal-excellent-symbolic'],
    wind_speed: ['weather-windy-symbolic'],
    precipitation: ['weather-showers-symbolic'],
    pressure: ['weather-overcast-symbolic'],
    monetary: ['money-symbolic', 'emblem-documents-symbolic'],
    data_rate: ['network-transmit-receive-symbolic'],
    data_size: ['drive-harddisk-symbolic'],
    carbon_dioxide: ['weather-fog-symbolic'],
    pm25: ['weather-fog-symbolic'],
};

const BINARY_SENSOR_ICONS = {
    door: ['door-symbolic', 'go-home-symbolic'],
    garage_door: ['go-home-symbolic'],
    window: ['window-symbolic', 'view-dual-symbolic'],
    opening: ['view-dual-symbolic'],
    motion: ['find-location-symbolic'],
    occupancy: ['avatar-default-symbolic'],
    presence: ['avatar-default-symbolic'],
    connectivity: ['network-wired-symbolic'],
    battery: ['battery-caution-symbolic'],
    smoke: ['dialog-warning-symbolic'],
    gas: ['dialog-warning-symbolic'],
    problem: ['dialog-warning-symbolic'],
    safety: ['security-high-symbolic'],
    lock: ['changes-allow-symbolic'],
    moisture: ['weather-showers-symbolic'],
    sound: ['audio-volume-high-symbolic'],
    plug: ['plug-symbolic', 'battery-full-charging-symbolic'],
    update: ['software-update-available-symbolic'],
};

const DOMAIN_ICONS = {
    alarm_control_panel: ['security-high-symbolic'],
    automation: ['emblem-system-symbolic'],
    button: ['media-playback-start-symbolic'],
    calendar: ['x-office-calendar-symbolic'],
    camera: ['camera-web-symbolic'],
    image: ['image-x-generic-symbolic'],
    climate: ['temperature-symbolic', 'weather-few-clouds-symbolic'],
    cover: ['view-dual-symbolic'],
    device_tracker: ['find-location-symbolic'],
    fan: ['weather-windy-symbolic'],
    humidifier: ['weather-showers-symbolic'],
    input_boolean: ['object-select-symbolic'],
    input_button: ['media-playback-start-symbolic'],
    input_number: ['view-sort-ascending-symbolic'],
    input_select: ['view-list-symbolic'],
    input_text: ['document-edit-symbolic'],
    light: ['display-brightness-symbolic'],
    lock: ['changes-prevent-symbolic'],
    media_player: ['audio-speakers-symbolic', 'multimedia-player-symbolic'],
    person: ['avatar-default-symbolic'],
    remote: ['input-gaming-symbolic'],
    scene: ['applications-graphics-symbolic', 'starred-symbolic'],
    script: ['system-run-symbolic', 'media-playback-start-symbolic'],
    sun: ['weather-clear-symbolic'],
    switch: ['system-shutdown-symbolic'],
    timer: ['alarm-symbolic'],
    update: ['software-update-available-symbolic'],
    vacuum: ['edit-clear-all-symbolic'],
    weather: ['weather-few-clouds-symbolic'],
    zone: ['find-location-symbolic'],
};

const WEATHER_ICONS = {
    sunny: 'weather-clear-symbolic',
    'clear-night': 'weather-clear-night-symbolic',
    cloudy: 'weather-overcast-symbolic',
    partlycloudy: 'weather-few-clouds-symbolic',
    rainy: 'weather-showers-scattered-symbolic',
    pouring: 'weather-showers-symbolic',
    snowy: 'weather-snow-symbolic',
    'snowy-rainy': 'weather-snow-symbolic',
    fog: 'weather-fog-symbolic',
    hail: 'weather-snow-symbolic',
    lightning: 'weather-storm-symbolic',
    'lightning-rainy': 'weather-storm-symbolic',
    windy: 'weather-windy-symbolic',
    'windy-variant': 'weather-windy-symbolic',
};

const FALLBACK_ICON = 'dialog-information-symbolic';

/**
 * Returns an icon for the entity: the user override if any (an icon name or
 * an absolute path), otherwise an icon chosen from the domain and device
 * class with fallbacks.
 *
 * @param {string} entityId
 * @param {object|undefined} entity
 * @param {object} overrides
 * @returns {Gio.Icon}
 */
export function getEntityIcon(entityId, entity, overrides = {}) {
    const custom = overrides[entityId]?.icon?.trim();
    if (custom?.startsWith('/'))
        return Gio.FileIcon.new(Gio.File.new_for_path(custom));
    // "mdi:" icons: the custom one, else the one set in Home Assistant.
    const mdiName = isMdiName(custom) ? custom
        : !custom && isMdiName(entity?.attributes?.icon) ? entity.attributes.icon : null;
    const mdiIcon = mdiName ? getMdiIcon(mdiName) : null;
    if (mdiIcon)
        return mdiIcon;

    const domain = getDomain(entityId);
    const deviceClass = entity?.attributes?.device_class;
    let names;

    if (domain === 'sensor')
        names = SENSOR_ICONS[deviceClass];
    else if (domain === 'binary_sensor')
        names = BINARY_SENSOR_ICONS[deviceClass];
    else if (domain === 'weather' && WEATHER_ICONS[entity?.state])
        names = [WEATHER_ICONS[entity.state]];
    else if (domain === 'sun')
        names = [entity?.state === 'below_horizon' ? 'weather-clear-night-symbolic' : 'weather-clear-symbolic'];
    else if (domain === 'lock')
        names = [entity?.state === 'unlocked' ? 'changes-allow-symbolic' : 'changes-prevent-symbolic'];

    names = [...custom && !isMdiName(custom) ? [custom] : [], ...names ?? DOMAIN_ICONS[domain] ?? [],
        'utilities-system-monitor-symbolic', FALLBACK_ICON];
    return Gio.ThemedIcon.new_from_names(names);
}

const TOGGLE_DOMAINS = new Set([
    'automation', 'fan', 'humidifier', 'input_boolean', 'light', 'siren', 'switch',
]);

/**
 * Describes what a click on the entity does.
 *
 * @param {string} entityId
 * @param {object|undefined} entity
 * @returns {{kind: 'toggle'|'activate', domain: string, service: string}|null}
 */
export function getEntityAction(entityId, entity) {
    if (!entity || entity.state === 'unavailable')
        return null;
    const domain = getDomain(entityId);

    if (TOGGLE_DOMAINS.has(domain))
        return {kind: 'toggle', domain, service: 'toggle'};

    switch (domain) {
    case 'cover':
        return {kind: 'toggle', domain, service: 'toggle'};
    case 'valve':
        return {kind: 'toggle', domain, service: 'toggle'};
    case 'lock':
        return {kind: 'toggle', domain, service: entity.state === 'locked' ? 'unlock' : 'lock'};
    case 'scene':
        return {kind: 'activate', domain, service: 'turn_on'};
    case 'script':
        return {kind: 'activate', domain, service: 'turn_on'};
    case 'button':
    case 'input_button':
        return {kind: 'activate', domain, service: 'press'};
    case 'media_player':
        return {kind: 'activate', domain, service: 'media_play_pause'};
    case 'vacuum':
        return {
            kind: 'activate',
            domain,
            service: entity.state === 'cleaning' ? 'return_to_base' : 'start',
        };
    default:
        return null;
    }
}

/** Whether a toggle-like entity is currently "on". */
export function isEntityActive(entityId, entity) {
    switch (getDomain(entityId)) {
    case 'cover':
    case 'valve':
        return ['open', 'opening'].includes(entity?.state);
    case 'lock':
        return entity?.state === 'locked';
    default:
        return entity?.state === 'on';
    }
}

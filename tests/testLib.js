// SPDX-License-Identifier: GPL-2.0-or-later
// Usage: gjs -m tests/testLib.js
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {FakeHomeAssistant, TOKEN} from './fakeHomeAssistant.js';
import {HAClient, ConnectionState, toWebSocketUrl, applyEntitiesUpdate} from '../lib/haClient.js';
import {insecureTlsOk, resolveUrl} from '../lib/network.js';
import {
    DisplayTimer, forPlace, isEntityVisible, getConditionEntities, getConditions, getVisibleFor, evaluateCondition,
} from '../lib/conditions.js';
import {
    foldMenuSettings, joinMenuSettings, migrateOverrides, reconcileOrder, renameEntityInSettings,
    replaceEntityId, sortByOrder,
} from '../lib/entityList.js';
import {MAX_SLEEP_DELAY_MS, SleepMonitor} from '../lib/sleepMonitor.js';
import Cairo from 'cairo';
import {exportConfig, importConfig} from '../lib/configFile.js';
import {ConfigSync, configFilePath} from '../lib/configSync.js';
import {
    MobileApp, isRegistrationGone, notificationActions, notifyServiceName, slugify,
} from '../lib/mobileApp.js';
import {
    PcSensors, SENSORS, batteryStateName, notRegisteredSensors, registerSensorData, sensorSwitch,
    updateSensorData,
} from '../lib/pcSensors.js';
import {
    CONVERSATION_TIMEOUT_MS, Conversation, findRegisteredDevice, pipelineEventResult, pipelineRunCommand,
    preferredAgent,
} from '../lib/assist.js';
import {historyCommand, isNumericEntity, paintSparkline, parseHistory, thinPoints} from '../lib/history.js';
import {getEntityColors} from '../lib/colors.js';
import {
    DEFAULT_EFFECT_DURATION, EFFECTS, EFFECT_PRESETS, effectAlpha, getEffect, getEffectRules, hasEffect, paintEffect, rotateHue,
} from '../lib/effects.js';
import {MjpegParser} from '../lib/mjpeg.js';
import {
    appliesIn, getRuleEntities, getRules, isRuleMet, legacyRules, migrateEntry, migrateRules, ruleColors,
    ruleEffect, ruleText, rulesHaveEffect, shownByRules,
} from '../lib/rules.js';
import {cardEntities, defaultBlocks, getCard} from '../lib/card.js';
import {
    findSoundFile, isSoundFile, listThemeSounds, normalizeSound, soundLabel, themeChain,
} from '../lib/sounds.js';
import {entityItems, lastSegment, matchItems, serviceItems, stateItems} from '../lib/completion.js';
import {getClickAction, isValidClickUrl, resolveClick, webUrl} from '../lib/clickActions.js';
import {
    SHORTCUT_SLOTS, firstFreeSlot, isActionComplete, parseActionData, parseShortcutActions,
    serviceCall, slotKey,
} from '../lib/shortcuts.js';
import {formatEntityState, applyTemplate, describeError, getEntityAction, getEntityIcon, isEntityActive} from '../lib/entities.js';
import {decodeImage, imageType} from '../lib/image.js';
import {getMdiIcon, listMdiIcons, setMdiDir, unloadMdi} from '../lib/mdi.js';

let failures = 0;
function check(name, cond, extra = '') {
    print(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` ${extra}`}`);
    if (!cond)
        failures++;
}
function eq(name, actual, expected) {
    check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}
function wait(ms) {
    return new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        r();
        return GLib.SOURCE_REMOVE;
    }));
}
async function until(fn, ms = 3000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (fn())
            return true;
        await wait(20);
    }
    return false;
}

function pureTests() {
    eq('ws url http', toWebSocketUrl('http://192.168.1.10:8123'), 'ws://192.168.1.10:8123/api/websocket');
    eq('ws url https trailing slash', toWebSocketUrl('https://ha.example.org/'), 'wss://ha.example.org/api/websocket');
    eq('ws url no scheme', toWebSocketUrl('homeassistant.local:8123'), 'ws://homeassistant.local:8123/api/websocket');
    eq('ws url sub path', toWebSocketUrl('https://example.org/ha'), 'wss://example.org/ha/api/websocket');
    eq('ws url invalid', toWebSocketUrl('ftp://x'), null);
    eq('ws url empty', toWebSocketUrl(''), null);

    const cfg = {mode: 'auto', internalUrl: 'http://in', externalUrl: 'https://out', homeSsids: ['HomeWifi'], wiredIsHome: false};

    // An invalid certificate is only accepted for the internal URL, where it
    // is meant to be used.
    const away = {available: true, ssids: ['CafeWifi'], wired: false};
    const home = {available: true, ssids: ['HomeWifi'], wired: false};
    eq('insecure at home', resolveUrl(cfg, home).insecureOk, true);
    eq('insecure never for the external URL', resolveUrl(cfg, away).insecureOk, false);
    eq('insecure not for the internal URL used away', resolveUrl({...cfg, externalUrl: ''}, away).insecureOk, false);
    eq('insecure not in external mode without external URL',
        resolveUrl({...cfg, mode: 'external', externalUrl: ''}, away).insecureOk, false);
    eq('insecure when the internal URL is forced', resolveUrl({...cfg, mode: 'internal'}, away).insecureOk, true);
    eq('insecure without home networks', resolveUrl({...cfg, homeSsids: [], externalUrl: ''}, away).insecureOk, true);
    eq('insecure rule alone', insecureTlsOk({...cfg, wiredIsHome: true, homeSsids: []}, away), false);

    // Links received in notifications: web pages only.
    eq('web url', webUrl('https://example.org/a?b=1', 'http://ha:8123'), 'https://example.org/a?b=1');
    eq('web path', webUrl('/lovelace/0', 'http://ha:8123/'), 'http://ha:8123/lovelace/0');
    eq('web relative', webUrl('lovelace', 'http://ha:8123'), 'http://ha:8123/lovelace');
    for (const bad of ['file:///etc/passwd', 'smb://host/share', 'ssh://host', 'javascript:alert(1)',
        'foo:bar', '//evil.example/x', 'http://', 'https://a b', '', null, {}, ' \n'])
        eq(`not a web page: ${JSON.stringify(bad)}`, webUrl(bad, 'http://ha:8123'), null);
    eq('web path without server', webUrl('/lovelace', ''), null);

    eq('error code in words', describeError('not-connected'), 'not connected to Home Assistant');
    eq('other error kept', describeError('HTTP 500'), 'HTTP 500');
    eq('auto at home', resolveUrl(cfg, {available: true, ssids: ['HomeWifi'], wired: false}).url, 'http://in');
    eq('auto away', resolveUrl(cfg, {available: true, ssids: ['CafeWifi'], wired: false}).url, 'https://out');
    eq('auto no NM', resolveUrl(cfg, {available: false, ssids: [], wired: false}).url, 'https://out');
    eq('auto wired not home', resolveUrl(cfg, {available: true, ssids: [], wired: true}).url, 'https://out');
    eq('auto wired home', resolveUrl({...cfg, wiredIsHome: true}, {available: true, ssids: [], wired: true}).url, 'http://in');
    eq('auto no external', resolveUrl({...cfg, externalUrl: ''}, {available: true, ssids: [], wired: false}).url, 'http://in');
    eq('force internal', resolveUrl({...cfg, mode: 'internal'}, {available: true, ssids: [], wired: false}).url, 'http://in');
    eq('force external', resolveUrl({...cfg, mode: 'external'}, {available: true, ssids: ['HomeWifi'], wired: false}).url, 'https://out');
    eq('nothing', resolveUrl({...cfg, internalUrl: '', externalUrl: ''}, {available: true, ssids: [], wired: false}).location, 'none');

    const m = new Map();
    applyEntitiesUpdate(m, {a: {'light.a': {s: 'on', a: {friendly_name: 'A', brightness: 3}, lc: 1700000000}}});
    eq('diff add', m.get('light.a').state, 'on');
    applyEntitiesUpdate(m, {c: {'light.a': {'+': {s: 'off', lc: 1700000100}, '-': {a: ['brightness']}}}});
    eq('diff change', [m.get('light.a').state, m.get('light.a').attributes], ['off', {friendly_name: 'A'}]);
    applyEntitiesUpdate(m, {r: ['light.a']});
    eq('diff remove', m.size, 0);

    const t = formatEntityState({state: '21.456', attributes: {unit_of_measurement: '°C'}}, 'sensor.t', {decimals: 1});
    check('format decimals', t.state === '21.5' || t.state === '21,5', t.state);
    eq('format template', applyTemplate('{name}: {value}', {name: 'X', value: '1 W'}), 'X: 1 W');
    eq('format binary door', formatEntityState({state: 'on', attributes: {device_class: 'door'}}, 'binary_sensor.d').state, 'Open');
    eq('format missing', formatEntityState(undefined, 'sensor.x').value, '—');
    eq('action light', getEntityAction('light.a', {state: 'on'})?.service, 'toggle');
    eq('action lock', getEntityAction('lock.a', {state: 'locked'})?.service, 'unlock');
    eq('action sensor', getEntityAction('sensor.a', {state: '1'}), null);
    eq('active lock', isEntityActive('lock.a', {state: 'locked'}), true);

    const states = {'binary_sensor.m': {state: 'on'}, 'sensor.t': {state: '21.5'}, 'person.r': {state: 'home'}};
    const get = id => states[id];
    eq('cond none', isEntityVisible(undefined, get), true);
    eq('cond eq', evaluateCondition({entity: 'binary_sensor.m', op: 'eq', value: 'on'}, get), true);
    eq('cond eq case', evaluateCondition({entity: 'person.r', op: 'eq', value: 'Home'}, get), true);
    eq('cond eq list', evaluateCondition({entity: 'person.r', op: 'eq', value: 'work, home'}, get), true);
    eq('cond ne', evaluateCondition({entity: 'binary_sensor.m', op: 'ne', value: 'on'}, get), false);
    eq('cond gt', evaluateCondition({entity: 'sensor.t', op: 'gt', value: '20'}, get), true);
    eq('cond lt', evaluateCondition({entity: 'sensor.t', op: 'lt', value: '20'}, get), false);
    eq('cond lt non numeric', evaluateCondition({entity: 'person.r', op: 'lt', value: '20'}, get), false);
    eq('cond missing entity', evaluateCondition({entity: 'sensor.x', op: 'ne', value: 'on'}, get), false);
    const two = {conditions: [{entity: 'binary_sensor.m', op: 'eq', value: 'on'}, {entity: 'sensor.t', op: 'gt', value: '30'}]};
    eq('cond all', isEntityVisible(two, get), false);
    eq('cond any', isEntityVisible({...two, match: 'any'}, get), true);
    eq('cond invalid ignored', isEntityVisible({conditions: [{entity: 'x', op: 'eq'}]}, get), true);
    eq('cond entities', getConditionEntities({a: two, b: {name: 'x'}}).sort(), ['binary_sensor.m', 'sensor.t']);
}

async function clientTests() {
    const fake = new FakeHomeAssistant();

    // Bad token
    const bad = new HAClient();
    bad.configure({url: fake.url, token: 'nope'});
    await until(() => bad.state === ConnectionState.AUTH_FAILED);
    eq('auth failed', bad.state, ConnectionState.AUTH_FAILED);
    bad.destroy();

    // Unreachable
    const down = new HAClient({autoReconnect: false});
    down.configure({url: 'http://127.0.0.1:1', token: TOKEN});
    await until(() => down.state === ConnectionState.ERROR);
    eq('unreachable', down.state, ConnectionState.ERROR);
    down.destroy();

    // Good
    const client = new HAClient();
    let changes = 0;
    client.connect('entities-changed', () => changes++);
    client.setEntityFilter(['sensor.living_room_temperature', 'light.kitchen']);
    client.configure({url: fake.url, token: TOKEN});
    await until(() => client.entities.size === 2);
    eq('connected', client.state, ConnectionState.CONNECTED);
    eq('config', client.config?.location_name, 'Home');
    eq('filtered entities', [...client.entities.keys()].sort(), ['light.kitchen', 'sensor.living_room_temperature']);

    const services = await client.fetchServices();
    eq('get_services', Object.keys(services.light), ['turn_on', 'toggle']);
    const states = await client.fetchStates();
    eq('get_states', states.length, Object.keys(fake.states).length);

    await client.callService('light', 'toggle', 'light.kitchen');
    await until(() => client.entities.get('light.kitchen').state === 'on');
    eq('toggle propagated', client.entities.get('light.kitchen').state, 'on');

    // Every entity while the menu is open ("all entities"), without
    // clearing the entities in between (no flicker of the top bar).
    let emptied = false;
    const emptyId = client.connect('entities-changed', () => {
        if (client.entities.size === 0)
            emptied = true;
    });
    client.fullSubscription = true;
    await until(() => client.entities.size === Object.keys(fake.states).length);
    eq('full subscription', client.entities.size, Object.keys(fake.states).length);
    check('entities never emptied', !emptied);
    client.fullSubscription = false;
    await until(() => client.entities.size === 2);
    eq('back to the filter', client.entities.size, 2);
    client.disconnect(emptyId);

    client.setEntityFilter(null);
    await until(() => client.entities.size === Object.keys(fake.states).length);
    eq('unfiltered entities', client.entities.size, Object.keys(fake.states).length);

    // Reconnect after server drop
    fake.dropConnections();
    await until(() => client.state !== ConnectionState.CONNECTED, 2000);
    check('noticed drop', client.state !== ConnectionState.CONNECTED, client.state);
    await until(() => client.state === ConnectionState.CONNECTED && client.entities.size > 0, 6000);
    eq('reconnected', client.state, ConnectionState.CONNECTED);

    // Areas (directly or through the device)
    await until(() => client.areas.size > 0);
    eq('area direct', client.areas.get('light.kitchen'), 'Kitchen');
    eq('area via device', client.areas.get('camera.entrance'), 'Entrance');
    eq('no area', client.areas.get('lock.front'), undefined);
    // Registry changes: areas loaded again, entity renames reported.
    const renames = [];
    client.connect('entity-renamed', (_c, oldId, newId) => renames.push([oldId, newId]));
    await until(() => (fake.eventSubscriptions ?? []).length >= 3);
    const areaLoads = fake.areaListCount;
    fake.fireEvent('entity_registry_updated', {action: 'update', entity_id: 'light.cuisine',
        old_entity_id: 'light.kitchen', changes: {entity_id: 'light.kitchen'}});
    fake.fireEvent('area_registry_updated', {action: 'update', area_id: 'kitchen'});
    await until(() => fake.areaListCount === areaLoads + 1, 3000);
    eq('entity renamed', renames, [['light.kitchen', 'light.cuisine']]);
    eq('registries reloaded once', fake.areaListCount, areaLoads + 1);

    eq('display precision', [client.precisions.get('sensor.living_room_temperature'), client.precisions.has('lock.front')], [1, false]);

    // Persistent notifications
    await until(() => client.notifications.size > 0);
    eq('notifications current', [...client.notifications.keys()], ['welcome']);
    let lastNotificationEvent = null;
    client.connect('notifications-changed', (_c, e) => (lastNotificationEvent = e));
    fake.addNotification('Door', 'The door is open');
    await until(() => lastNotificationEvent?.type === 'added');
    eq('notification added', client.notifications.get(lastNotificationEvent.ids[0])?.message, 'The door is open');
    await client.callService('persistent_notification', 'dismiss', undefined, {notification_id: 'welcome'});
    eq('no target without entity', 'target' in fake.calls.at(-1), false);
    await until(() => !client.notifications.has('welcome'));
    eq('notification dismissed', client.notifications.has('welcome'), false);

    // Camera image through the HTTP API with the token
    // MJPEG stream
    fake.streamLength = 5;
    const stream = await client.openStream('/api/camera_proxy_stream/camera.entrance', null);
    const parser = new MjpegParser();
    let streamed = 0;
    for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const chunk = await new Promise((resolve, reject) => stream.read_bytes_async(65536,
            GLib.PRIORITY_DEFAULT, null, (_s, r) => {
                try {
                    resolve(stream.read_bytes_finish(r));
                } catch (e) {
                    reject(e);
                }
            }));
        if (chunk.get_size() === 0)
            break;
        streamed += parser.push(chunk.toArray()).length;
    }
    eq('mjpeg stream frames', streamed, 5);
    let streamError = '';
    try {
        await client.openStream('/api/camera_proxy_stream/camera.unknown', null);
    } catch (e) {
        streamError = e.message;
    }
    eq('mjpeg stream 404', streamError, 'HTTP 404');

    const snapshot = await client.fetchBinary('/api/image_proxy/image.entrance_snapshot');
    check('image entity fetched', snapshot.bytes.get_size() > 100);
    const image = await client.fetchBinary('/api/camera_proxy/camera.entrance');
    eq('camera content type', image.contentType, 'image/jpeg');
    check('camera bytes', image.bytes.get_size() > 1000);
    let cameraError = null;
    try {
        await client.fetchBinary('/api/camera_proxy/camera.unknown');
    } catch (e) {
        cameraError = e.message;
    }
    eq('camera 404', cameraError, 'HTTP 404');

    // Assist: runs the intent stage of a pipeline
    let appDeviceId = null;
    let pipelineId = '';
    const conversation = new Conversation({
        send: command => client.sendCommand(command),
        stream: (command, onEvent) => client.streamCommand(command, onEvent),
        pipelineId: () => pipelineId,
        appDeviceId: () => appDeviceId,
    });
    const first = await conversation.ask('turn off the kitchen', 1000);
    eq('assist answer', [first.speech, first.error, first.code], ['Turned off the kitchen', false, null]);
    eq('assist pipeline run', [fake.pipelineRuns[0].start_stage, fake.pipelineRuns[0].end_stage,
        fake.pipelineRuns[0].input, fake.pipelineRuns[0].pipeline, fake.pipelineRuns[0].device_id],
    ['intent', 'intent', {text: 'turn off the kitchen'}, undefined, undefined]);
    const second = await conversation.ask('blah', 2000);
    eq('assist error', [second.error, second.code], [true, 'no_intent_match']);
    eq('conversation continued', fake.pipelineRuns[1].conversation_id, 'run-1');
    const light = await conversation.ask('turn on the light', 3000);
    eq('no area without device', [light.error, light.code], [true, 'no_valid_targets']);

    // A new conversation from the registered computer, with a chosen pipeline.
    appDeviceId = 'app-device-1';
    pipelineId = 'p1';
    const fromDevice = await conversation.ask('turn on the light', 3000 + CONVERSATION_TIMEOUT_MS + 1);
    const lastRun = () => fake.pipelineRuns[fake.pipelineRuns.length - 1];
    check('conversation restarted', lastRun().conversation_id === undefined);
    eq('device and pipeline sent', [lastRun().device_id, lastRun().pipeline], ['dev-computer', 'p1']);
    eq('area of the device', fromDevice.error, false);

    // A deleted pipeline falls back to the preferred one.
    pipelineId = 'deleted';
    await conversation.ask('kitchen', 4000 + 2 * CONVERSATION_TIMEOUT_MS);
    eq('deleted pipeline', lastRun().pipeline, undefined);

    // Without assist_pipeline: conversation/process with the pipeline agent.
    fake.noPipelineRun = true;
    pipelineId = '';
    const legacy = new Conversation({
        send: command => client.sendCommand(command),
        stream: (command, onEvent) => client.streamCommand(command, onEvent),
    });
    const old = await legacy.ask('turn off the kitchen', 1000);
    eq('legacy answer', [old.speech, old.error], ['Turned off the kitchen', false]);
    eq('legacy preferred pipeline used', [fake.conversations[0].agent_id, fake.conversations[0].language],
        ['conversation.maison', 'fr']);
    fake.noPipelineRun = false;

    // History
    const history = await client.fetchHistory(['sensor.living_room_temperature', 'light.kitchen'], 24);
    check('history fetched', parseHistory(history, 'sensor.living_room_temperature').length === 48);
    check('no history for a light', parseHistory(history, 'light.kitchen').length === 0);

    // Waiting helper
    const c2 = new HAClient({autoReconnect: false, subscribe: false});
    c2.configure({url: fake.url, token: TOKEN});
    await c2.waitForConnection();
    eq('waitForConnection', c2.state, ConnectionState.CONNECTED);
    c2.close();
    eq('closed', c2.state, ConnectionState.DISCONNECTED);
    c2.destroy();

    client.destroy();
    fake.stop();
    check('changes emitted', changes > 0);
}

function treeTests() {
    const states = {
        'binary_sensor.motion': {state: 'on'},
        'binary_sensor.door': {state: 'off'},
        'sun.sun': {state: 'below_horizon'},
        'sensor.lux': {state: '12'},
    };
    const get = id => states[id];
    const motion = {entity: 'binary_sensor.motion', op: 'eq', value: 'on'};
    const door = {entity: 'binary_sensor.door', op: 'eq', value: 'on'};
    const night = {entity: 'sun.sun', op: 'eq', value: 'below_horizon'};
    const dark = {entity: 'sensor.lux', op: 'lt', value: '10'};
    // motion AND (night OR dark)
    const o1 = {conditions: [motion, {match: 'any', conditions: [night, dark]}]};
    eq('tree and/or met', isEntityVisible(o1, get), true);
    // (motion AND door) OR dark
    const o2 = {match: 'any', conditions: [{match: 'all', conditions: [motion, door]}, dark]};
    eq('tree or/and not met', isEntityVisible(o2, get), false);
    states['binary_sensor.door'].state = 'on';
    eq('tree or/and met', isEntityVisible(o2, get), true);
    // nested 3 levels
    const o3 = {conditions: [{match: 'any', conditions: [{conditions: [dark]}, {conditions: [night, door]}]}]};
    eq('tree nested', isEntityVisible(o3, get), true);
    eq('tree empty groups ignored', isEntityVisible({conditions: [{match: 'any', conditions: []}]}, get), true);
    eq('tree flattened', getConditions(o2).length, 3);
    eq('tree entities', getConditionEntities({a: o1}).sort(),
        ['binary_sensor.motion', 'sensor.lux', 'sun.sun']);
    eq('legacy flat list', isEntityVisible({match: 'any', conditions: [door, dark]}, get), true);

    // Texts depending on the state
    const labels = [{op: 'eq', value: 'on', text: 'Enabled'}, {op: 'gt', value: '25', text: 'Hot ({value})'}];
    eq('state label on', formatEntityState({state: 'on'}, 'switch.x', {labels}).value, 'Enabled');
    eq('state label off untouched', formatEntityState({state: 'off'}, 'switch.x', {labels}).value, 'Off');
    eq('state label template', formatEntityState({state: '27', attributes: {unit_of_measurement: '°C'}},
        'sensor.t', {labels}).value, 'Hot (27\u00a0°C)');

    // Colors
    const temp = {state: '27'};
    const getT = id => (id === 'sensor.t' ? temp : undefined);
    const colors = {colors: {icon: '#3584e4', rules: [
        {op: 'gt', value: '25', icon: '#e01b24', text: '#e01b24'},
        {op: 'gt', value: '20', text: '#ff7800'},
    ]}};
    eq('colors first rule', getEntityColors('sensor.t', colors, 'panel', getT), {icon: '#e01b24', text: '#e01b24'});
    temp.state = '22';
    eq('colors second rule keeps base icon', getEntityColors('sensor.t', colors, 'menu', getT), {icon: '#3584e4', text: '#ff7800'});
    temp.state = '10';
    eq('colors base', getEntityColors('sensor.t', colors, 'panel', getT), {icon: '#3584e4', text: null});
    const separate = {...colors, separateColors: true, menuColors: {text: '#ffffff'}};
    eq('colors separate menu', getEntityColors('sensor.t', separate, 'menu', getT), {icon: null, text: '#ffffff'});
    eq('colors separate panel', getEntityColors('sensor.t', separate, 'panel', getT), {icon: '#3584e4', text: null});
    eq('colors invalid ignored', getEntityColors('sensor.t', {colors: {icon: 'red;x'}}, 'panel', getT), {icon: null, text: null});
    eq('colors none', getEntityColors('sensor.t', undefined, 'panel', getT), {icon: null, text: null});
}

function assistTests() {
    eq('agent of the preferred pipeline', preferredAgent({
        pipelines: [{id: 'a', conversation_engine: 'conversation.x', conversation_language: 'en'},
            {id: 'b', conversation_engine: 'conversation.openai', conversation_language: '*'}],
        preferred_pipeline: 'b',
    }), {agentId: 'conversation.openai', language: null});
    eq('no pipeline', preferredAgent(null), {agentId: null, language: null});
    eq('agent of a chosen pipeline', preferredAgent({
        pipelines: [{id: 'a', conversation_engine: 'conversation.x', conversation_language: 'en'}],
        preferred_pipeline: 'b',
    }, 'a'), {agentId: 'conversation.x', language: 'en'});
    eq('registered device', findRegisteredDevice([
        {id: 'd1', identifiers: [['zha', 'x']]},
        {id: 'd2', identifiers: [['mobile_app', 'abc']]},
    ], 'abc'), 'd2');
    eq('unregistered device', findRegisteredDevice([{id: 'd1'}], 'abc'), null);
    eq('pipeline command', pipelineRunCommand('hi', {deviceId: 'd', conversationId: 'c'}), {
        type: 'assist_pipeline/run', start_stage: 'intent', end_stage: 'intent',
        input: {text: 'hi'}, conversation_id: 'c', device_id: 'd',
    });
    eq('pipeline event ignored', pipelineEventResult({type: 'intent-start'}), undefined);
    eq('pipeline intent end', pipelineEventResult({type: 'intent-end', data: {intent_output: {a: 1}}}), {a: 1});
    let pipelineError = null;
    try {
        pipelineEventResult({type: 'error', data: {code: 'intent-failed', message: 'Boom'}});
    } catch (e) {
        pipelineError = [e.code, e.message];
    }
    eq('pipeline error', pipelineError, ['intent-failed', 'Boom']);
}

function completionTests() {
    const entities = entityItems([
        {entity_id: 'light.kitchen', state: 'on', attributes: {friendly_name: 'Kitchen'}},
        {entity_id: 'sensor.kitchen_temperature', state: '21', attributes: {friendly_name: 'Température cuisine'}},
        {entity_id: 'light.living_room', state: 'off', attributes: {friendly_name: 'Living room lamp'}},
        {entity_id: 'switch.coffee', state: 'off', attributes: {}},
    ]);
    eq('entities sorted by name', entities.map(e => e.label),
        ['Kitchen', 'Living room lamp', 'switch.coffee', 'Température cuisine']);
    eq('match id prefix first', matchItems(entities, 'light').map(e => e.key), ['light.kitchen', 'light.living_room']);
    eq('match object id', matchItems(entities, 'kit').map(e => e.key), ['light.kitchen', 'sensor.kitchen_temperature']);
    eq('match accents and words', matchItems(entities, 'temperature cuis').map(e => e.key), ['sensor.kitchen_temperature']);
    eq('match label', matchItems(entities, 'lamp').map(e => e.key), ['light.living_room']);
    eq('empty query lists all', matchItems(entities, ' ').length, 4);
    eq('limit', matchItems(entities, '', 2).length, 2);
    const services = serviceItems({light: {turn_on: {name: 'Turn on'}}, script: {leave: {}}});
    eq('services', services.map(s => [s.key, s.label]), [['light.turn_on', 'Turn on'], ['script.leave', 'script.leave']]);
    eq('match service', matchItems(services, 'turn').map(s => s.key), ['light.turn_on']);
    eq('states of a select', stateItems({entity_id: 'input_select.mode', state: 'eco', attributes: {options: ['eco', 'comfort']}}).map(s => s.key),
        ['eco', 'comfort', 'unavailable', 'unknown']);
    eq('states of a light', stateItems({entity_id: 'light.a', state: 'off', attributes: {}}).map(s => s.key),
        ['off', 'on', 'unavailable', 'unknown']);
    eq('states of an unknown entity', stateItems(undefined, 'lock').map(s => s.key).slice(0, 2), ['locked', 'unlocked']);
    eq('last segment', lastSegment('home, wo').query, 'wo');
    eq('replace last segment', lastSegment('home,wo').replace('work'), 'home, work');
    eq('replace single', lastSegment('ho').replace('home'), 'home');
}

function clickTests() {
    const o = {
        panelClick: {type: 'url', url: '/lovelace/energy'},
        menuClick: {type: 'action', action: 'input_number.set_value', data: {value: 20}},
    };
    eq('default click', getClickAction({}, 'panel'), null);
    eq('default type', getClickAction({panelClick: {type: 'default'}}, 'panel'), null);
    eq('unknown type', getClickAction({panelClick: {type: 'x'}}, 'panel'), null);
    eq('open a page', resolveClick(getClickAction(o, 'panel'), 'sensor.p'), {kind: 'open', url: '/lovelace/energy'});
    eq('action on this entity', resolveClick(getClickAction(o, 'menu'), 'input_number.t'),
        {kind: 'call', domain: 'input_number', service: 'set_value', entityId: 'input_number.t', data: {value: 20}});
    eq('action on another entity', resolveClick({type: 'action', action: 'light.turn_on', target: 'other', entity: 'light.a'}, 'sensor.p').entityId, 'light.a');
    eq('action on no entity', resolveClick({type: 'action', action: 'script.leave', target: 'none'}, 'sensor.p').entityId, null);
    eq('incomplete action does nothing', resolveClick({type: 'action', action: 'script'}, 'sensor.p'), {kind: 'none'});
    eq('bad url does nothing', resolveClick({type: 'url', url: 'energy'}, 'sensor.p'), {kind: 'none'});
    eq('toggle', resolveClick({type: 'toggle'}, 'light.a').service, 'toggle');
    eq('history', resolveClick({type: 'history'}, 'sensor.a b').url, '/history?entity_id=sensor.a%20b');
    eq('none', resolveClick({type: 'none'}, 'x'), {kind: 'none'});
    eq('default', resolveClick(null, 'x'), {kind: 'default'});
    check('urls', isValidClickUrl('/a') && isValidClickUrl('https://x.org/y') && !isValidClickUrl('a') && !isValidClickUrl('javascript:x'));
}

function shortcutTests() {
    eq('slot key', slotKey(3), 'shortcut-3');
    eq('parse drops junk', parseShortcutActions('{"1":{"type":"menu"},"2":{"type":"x"},"11":{"type":"menu"}}'),
        {1: {type: 'menu'}});
    eq('parse invalid JSON', parseShortcutActions('{'), {});
    eq('toggle call', serviceCall({type: 'toggle', entity: 'light.office'}),
        {domain: 'homeassistant', service: 'toggle', entityId: 'light.office', data: {}});
    eq('toggle needs entity', serviceCall({type: 'toggle', entity: ''}), null);
    eq('action call', serviceCall({type: 'action', action: ' light.turn_off ', entity: 'all', data: {transition: 2}}),
        {domain: 'light', service: 'turn_off', entityId: 'all', data: {transition: 2}});
    eq('action without entity', serviceCall({type: 'action', action: 'script.leave', entity: '', data: [1]}),
        {domain: 'script', service: 'leave', entityId: null, data: {}});
    eq('action invalid', serviceCall({type: 'action', action: 'script'}), null);
    check('complete', isActionComplete({type: 'menu'}) && isActionComplete({type: 'assist', text: 'hi'}) &&
        !isActionComplete({type: 'assist', text: ' '}) && !isActionComplete({type: 'action', action: ''}));
    eq('first free slot', firstFreeSlot({1: {}, 2: {}, 4: {}}), 3);
    const full = Object.fromEntries(Array.from({length: SHORTCUT_SLOTS}, (_, i) => [i + 1, {}]));
    eq('no free slot', firstFreeSlot(full), 0);
    eq('data empty', parseActionData(' '), {});
    eq('data object', parseActionData('{"a": 1}'), {a: 1});
    check('data invalid', parseActionData('[1]') === null && parseActionData('{') === null);
    const schema = memorySettings().settings_schema;
    check('schema has every slot', Array.from({length: SHORTCUT_SLOTS}, (_, i) => slotKey(i + 1))
        .every(key => schema.has_key(key)));
}

function displayTimeTests() {
    const cond = {conditions: [{entity: 'binary_sensor.motion', op: 'eq', value: 'on'}]};
    check('visibleFor needs conditions', getVisibleFor({visibleFor: 30}) === 0);
    check('visibleFor read', getVisibleFor({...cond, visibleFor: 30}) === 30);
    check('visibleFor rejects junk', getVisibleFor({...cond, visibleFor: 'x'}) === 0 &&
        getVisibleFor({...cond, visibleFor: -5}) === 0);
    const t = new DisplayTimer();
    const s = 1000000;
    check('while met, no duration', t.check('a', true, 0, 0).visible && !t.check('a', false, 0, s).visible);
    check('shown at start', t.check('b', true, 30, 0).visible);
    check('still shown at 29 s', t.check('b', true, 30, 29 * s).remaining === s);
    check('hidden at 30 s while met', !t.check('b', true, 30, 30 * s).visible);
    check('hidden at 60 s while met', !t.check('b', true, 30, 60 * s).visible);
    t.check('b', false, 30, 61 * s);
    check('shown again when met again', t.check('b', true, 30, 62 * s).visible);
    check('hidden when not met', !t.check('c', false, 30, 0).visible);
}

function entityListTests() {
    eq('replace entity id', replaceEntityId({'light.a': {conditions: [{entity: 'light.a'}], name: 'light.ab'},
        list: ['light.a', 'x']}, 'light.a', 'light.b'),
    {'light.b': {conditions: [{entity: 'light.b'}], name: 'light.ab'}, list: ['light.b', 'x']});
    const renamed = memorySettings();
    renamed.set_strv('panel-entities', ['light.a', 'sensor.t']);
    renamed.set_strv('entity-order', ['sensor.t', 'light.a']);
    renamed.set_string('entity-overrides', JSON.stringify({'sensor.t': {conditions: [{entity: 'light.a', op: 'eq', value: 'on'}]}}));
    renamed.set_string('shortcut-actions', JSON.stringify({1: {type: 'toggle', entity: 'light.a'}}));
    check('rename in settings', renameEntityInSettings(renamed, 'light.a', 'light.b'));
    eq('renamed everywhere', [renamed.get_strv('panel-entities'), renamed.get_strv('entity-order'),
        JSON.parse(renamed.get_string('entity-overrides'))['sensor.t'].conditions[0].entity,
        JSON.parse(renamed.get_string('shortcut-actions'))[1].entity],
    [['light.b', 'sensor.t'], ['sensor.t', 'light.b'], 'light.b', 'light.b']);
    check('unknown entity not renamed', !renameEntityInSettings(renamed, 'light.zzz', 'light.y'));
    eq('sort by order', sortByOrder(['c', 'a', 'x', 'b'], ['a', 'b', 'c']), ['a', 'b', 'c', 'x']);
    eq('reconcile order', reconcileOrder(['b'], ['a', 'b'], ['c', 'a']), ['b', 'a', 'c']);
    const cond = [{entity: 'binary_sensor.motion', op: 'eq', value: 'on'}];
    const legacy = {
        'sensor.a': {separateColors: true, colors: {icon: '#111111'}, menuColors: {icon: '#222222'},
            conditions: cond, visibleFor: 10},
        'sensor.b': {separateColors: true, colors: {icon: '#111111'}, menuColors: {icon: '#333333'}},
        'sensor.c': {name: 'C'},
    };
    const {overrides, changed} = migrateOverrides(legacy, ['sensor.a']);
    check('migration changed', changed);
    eq('in both places: menu has its own settings', overrides['sensor.a'], {
        colors: {icon: '#111111'}, menuColors: {icon: '#222222'}, conditions: cond, visibleFor: 10,
        menuOwn: true, menuConditions: cond, menuVisibleFor: 10,
    });
    eq('menu only: menu colors kept', overrides['sensor.b'], {colors: {icon: '#333333'}});
    eq('untouched', overrides['sensor.c'], {name: 'C'});
    check('migration idempotent', !migrateOverrides(overrides, ['sensor.a']).changed);
    const view = forPlace(overrides['sensor.a'], 'menu');
    check('menu view uses menu conditions', getConditions(view).length === 1 && getVisibleFor(view) === 10);
    const own = {...overrides['sensor.a'], menuConditions: [], menuVisibleFor: undefined};
    check('menu without conditions', getConditions(forPlace(own, 'menu')).length === 0 &&
        getConditions(forPlace(own, 'panel')).length === 1);
    check('menu conditions watched', getConditionEntities({x: {menuOwn: true,
        menuConditions: [{entity: 'sensor.z', op: 'eq', value: '1'}]}}).includes('sensor.z'));
    eq('join', joinMenuSettings(overrides['sensor.a']), {colors: {icon: '#111111'}, conditions: cond, visibleFor: 10});
    eq('fold keeps the menu settings', foldMenuSettings({colors: {icon: '#1'}, conditions: cond, menuOwn: true,
        menuColors: {icon: '#2'}}), {colors: {icon: '#2'}});
    check('menu colors when own', getEntityColors('sensor.a', overrides['sensor.a'], 'menu', () => undefined).icon === '#222222');
}

function effectTests() {
    check('no effect', getEffect({}) === null && getEffect({changeEffect: 'nope'}) === null);
    eq('effect defaults', getEffect({changeEffect: 'blink'}),
        {type: 'blink', rgb: [0x35 / 255, 0x84 / 255, 0xe4 / 255], duration: DEFAULT_EFFECT_DURATION});
    eq('effect color and duration', getEffect({changeEffect: 'comet', effectColor: '#ff0000', effectDuration: 0}),
        {type: 'comet', rgb: [1, 0, 0], duration: 0});
    check('bad duration', getEffect({changeEffect: 'hue', effectDuration: -3}).duration === DEFAULT_EFFECT_DURATION);
    // Effects by value: first rule met, else the base effect.
    const byValue = {
        changeEffect: 'static',
        effectRules: [
            {op: 'gt', value: '25', changeEffect: 'blink', effectColor: '#ff0000', effectDuration: 0},
            {op: 'eq', value: 'unavailable,unknown', changeEffect: ''},
            {op: 'eq', value: '20', changeEffect: 'bogus'},
        ],
    };
    const temp = value => id => (id === 'sensor.t' ? {state: value} : undefined);
    eq('rule met', getEffect(byValue, 'sensor.t', temp('30')), {type: 'blink', rgb: [1, 0, 0], duration: 0});
    eq('rule with no effect', getEffect(byValue, 'sensor.t', temp('unknown')), null);
    eq('no rule met: base effect', getEffect(byValue, 'sensor.t', temp('20'))?.type, 'static');
    eq('without entity: base effect', getEffect(byValue)?.type, 'static');
    eq('invalid rules dropped', getEffectRules(byValue).length, 2);
    check('has effect', hasEffect(byValue) && hasEffect({effectRules: [{op: 'eq', value: 'on', changeEffect: 'comet'}]}) &&
        !hasEffect({effectRules: [{op: 'eq', value: 'on', changeEffect: ''}]}) && !hasEffect({}));
    eq('rules only, no rule met', getEffect({effectRules: byValue.effectRules}, 'sensor.t', temp('10')), null);
    for (const type of EFFECTS) {
        const values = [0, 0.1, 0.3, 0.6, 1.1, 2.0].map(t => effectAlpha(type, t));
        check(`alpha in range: ${type}`, values.every(a => a >= 0 && a <= 1), values.join(' '));
    }
    check('heartbeat beats', effectAlpha('heartbeat', 0.1) > 0.6 && effectAlpha('heartbeat', 0.8) < 0.2);
    check('blink blinks', effectAlpha('blink', 0.2) > 0.5 && effectAlpha('blink', 0.7) === 0);
    const red = rotateHue([1, 0, 0], 120);
    check('hue rotates red to green', red[1] > 0.9 && red[0] < 0.1, red.join(' '));
    eq('hue 0 unchanged', rotateHue([0.2, 0.4, 0.6], 0).map(v => Math.round(v * 100)), [20, 40, 60]);
    // Painting works on a cairo surface.
    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 80, 24);
    const cr = new Cairo.Context(surface);
    for (const type of EFFECTS)
        paintEffect(cr, Cairo, 80, 24, getEffect({changeEffect: type}), 0.5);
    cr.$dispose();
    check('effects painted', true);
    for (const preset of EFFECT_PRESETS)
        check(`preset valid: ${preset.id}`, getEffect(preset)?.duration === preset.effectDuration);
}

let _schema = null;
/** Settings of the extension kept in memory, from a compiled copy of the schema. */
function memorySettings() {
    if (!_schema) {
        const dir = GLib.dir_make_tmp('ha-schema-XXXXXX');
        const repo = GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
        GLib.spawn_command_line_sync(`glib-compile-schemas --targetdir=${dir} ${repo}/schemas`);
        const source = Gio.SettingsSchemaSource.new_from_directory(dir, null, false);
        _schema = source.lookup('org.gnome.shell.extensions.ha-companion', false);
    }
    return new Gio.Settings({settings_schema: _schema, backend: Gio.memory_settings_backend_new()});
}

async function mobileAppTests() {
    eq('slugify', slugify('Robin’s Laptop é'), 'robin_s_laptop_e');
    eq('notify service', notifyServiceName('My-PC'), 'notify.mobile_app_my_pc');
    eq('actions', notificationActions({data: {actions: [{action: 'OPEN', title: 'Open'}, {title: 'no id'},
        {action: 'URL', title: 'Site', uri: '/lovelace/0'}]}}),
    [{action: 'OPEN', title: 'Open', uri: null}, {action: 'URL', title: 'Site', uri: '/lovelace/0'}]);

    const fake = new FakeHomeAssistant();
    const client = new HAClient({autoReconnect: false});
    client.configure({url: fake.url, token: TOKEN});
    await client.waitForConnection();
    const settings = memorySettings();
    settings.set_string('mobile-app-device-name', 'Test PC');
    const shown = [];
    const removed = [];
    const opened = [];
    const notifier = {
        notify: (title, body, onActivated, options) => shown.push({title, body, onActivated, ...options}),
        remove: tag => removed.push(tag),
    };
    const app = new MobileApp({client, settings, notifier, openUrl: u => opened.push(u), appVersion: '1.0'});
    settings.set_boolean('mobile-app-enabled', true);
    await until(() => fake.pushChannelCount === 1);
    eq('registered', [fake.registrations.length, fake.registrations[0].device_name,
        fake.registrations[0].app_data.push_websocket_channel], [1, 'Test PC', true]);
    check('registration saved', app.registration?.webhook_id === 'webhook-1');

    fake.push({title: 'Gate', message: 'Someone is at the gate', data: {tag: 'gate',
        actions: [{action: 'OPEN_GATE', title: 'Open'}, {action: 'URI', title: 'Camera', uri: '/lovelace/cams'}]}});
    await until(() => shown.length === 1);
    eq('push shown', [shown[0].title, shown[0].body, shown[0].tag, shown[0].actions.map(a => a.label)],
        ['Gate', 'Someone is at the gate', 'gate', ['Open', 'Camera']]);
    await until(() => fake.pushConfirms.length === 1);
    check('push confirmed', fake.pushConfirms[0] === 'c1');

    shown[0].actions[0].callback();
    const fired = () => fake.webhookCalls.filter(c => c.type === 'fire_event');
    await until(() => fired().length === 1);
    eq('action event', fired()[0], {webhookId: 'webhook-1', type: 'fire_event',
        data: {event_type: 'mobile_app_notification_action', event_data: {action: 'OPEN_GATE', tag: 'gate'}}});
    shown[0].actions[1].callback();
    eq('uri action opens', opened, ['/lovelace/cams']);

    fake.push({message: 'clear_notification', data: {tag: 'gate'}});
    await until(() => removed.length === 1);
    eq('notification cleared', removed, ['gate']);

    // Renamed: update_registration keeps the device in Home Assistant.
    settings.set_string('mobile-app-device-name', 'Office PC');
    await until(() => fake.webhookCalls.some(c => c.type === 'update_registration'));
    await until(() => app.registration.device_name === 'Office PC');
    eq('renamed without registering again', [fake.registrations.length,
        fake.registrations[0].device_name, app.registration.webhook_id], [1, 'Office PC', 'webhook-1']);

    // The device was deleted in Home Assistant: its webhook answers 200
    // with no body. Registers again, with the same device_id.
    let reregistered = 0;
    app.onRegistered(() => reregistered++);
    fake.registrations[0].removed = true;
    await app.webhook('update_sensor_states', []);
    eq('registered again', [fake.registrations.length, app.registration.webhook_id,
        fake.registrations[1].device_id === fake.registrations[0].device_id, reregistered],
    [2, 'webhook-2', true, 1]);
    await until(() => fake.pushChannelCount === 1 &&
        [...fake._pushChannels.values()].some(c => c.webhook_id === 'webhook-2'));
    check('push channel on the new webhook', true);

    // Sensors of the computer
    const shield = {
        locked: false, callbacks: [],
        connect(_signal, callback) {
            this.callbacks.push(callback);
            return this.callbacks.length;
        },
        disconnect() {},
    };
    const before = fake.webhookCalls.length;
    const sensors = new PcSensors({mobileApp: app, client, settings, screenShield: shield, idleMonitor: null});
    await until(() => fake.webhookCalls.slice(before).filter(c => c.type === 'update_sensor_states').length >= 1);
    const registered = fake.webhookCalls.slice(before).filter(c => c.type === 'register_sensor')
        .map(c => c.data.unique_id);
    eq('sensors registered', registered, ['screen_locked', 'user_active', 'suspended']);

    // A sensor read later (the battery) is registered with its first value.
    sensors._set('battery_level', 80);
    await until(() => fake.webhookCalls.some(c => c.type === 'register_sensor' &&
        c.data.unique_id === 'battery_level' && c.data.state === 80));
    check('late sensor registered', true);

    // Home Assistant lost a sensor (entity deleted): registered again.
    fake.registrations[1].sensors.delete('suspended');
    const beforeLost = fake.webhookCalls.length;
    sensors._set('suspended', true);
    await until(() => fake.webhookCalls.slice(beforeLost).some(c => c.type === 'register_sensor' &&
        c.data.unique_id === 'suspended' && c.data.state === true));
    check('lost sensor registered again', fake.registrations[1].sensors.has('suspended'));
    sensors._set('suspended', false);
    await until(() => fake.webhookCalls.some(c => c.type === 'update_sensor_states' &&
        c.data.some(d => d.unique_id === 'suspended' && d.state === false) &&
        fake.webhookCalls.indexOf(c) > beforeLost + 1));
    shield.locked = true;
    shield.callbacks.forEach(callback => callback());
    await until(() => fake.webhookCalls.some(c => c.type === 'update_sensor_states' &&
        c.data.some(d => d.unique_id === 'screen_locked' && d.state === true)));
    const last = fake.webhookCalls[fake.webhookCalls.length - 1];
    eq('lock sent', last.data.map(d => [d.unique_id, d.state]).sort(),
        [['screen_locked', true], ['user_active', false]]);
    // A sensor turned off is no longer sent.
    settings.set_strv('mobile-app-sensors-off', ['screen_locked']);
    await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => r()));
    const beforeOff = fake.webhookCalls.length;
    shield.locked = false;
    shield.callbacks.forEach(callback => callback());
    await until(() => fake.webhookCalls.slice(beforeOff).some(c => c.type === 'update_sensor_states' &&
        c.data.some(d => d.unique_id === 'user_active' && d.state === true)));
    const sentOff = fake.webhookCalls.slice(beforeOff).filter(c => c.type === 'update_sensor_states')
        .flatMap(c => c.data.map(d => d.unique_id));
    check('sensor turned off not sent', !sentOff.includes('screen_locked'), sentOff.join(','));
    settings.set_strv('mobile-app-sensors-off', []);
    shield.locked = true;
    shield.callbacks.forEach(callback => callback());
    await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => r()));

    settings.set_boolean('mobile-app-sensors', false);
    const count = fake.webhookCalls.length;
    shield.locked = false;
    shield.callbacks.forEach(callback => callback());
    await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => r()));
    check('nothing sent when off', fake.webhookCalls.length === count);
    sensors.destroy();

    settings.set_boolean('mobile-app-enabled', false);
    app.destroy();
    client.destroy();
    fake.stop();
}

function pcSensorTests() {
    eq('not registered sensors', notRegisteredSensors({
        a: {success: true}, b: {success: false, error: {code: 'not_registered'}},
        c: {success: false, error: {code: 'invalid_format'}},
    }), ['b']);
    eq('not registered of nothing', notRegisteredSensors(null), []);
    eq('registration gone', [
        isRegistrationGone('update_sensor_states', {status: 200, data: null}),
        isRegistrationGone('update_sensor_states', {status: 200, data: {}}),
        isRegistrationGone('fire_event', {status: 200, data: null}),
        isRegistrationGone('fire_event', {status: 410, data: null}),
    ], [true, false, false, true]);
    eq('sensor switches', ['screen_locked', 'battery_level', 'battery_state'].map(sensorSwitch),
        ['screen_locked', 'battery', 'battery']);
    eq('battery state', [batteryStateName(1), batteryStateName(4), batteryStateName(99)],
        ['charging', 'full', 'unknown']);
    const level = SENSORS.find(d => d.unique_id === 'battery_level');
    eq('register battery', registerSensorData(level, 80), {unique_id: 'battery_level', name: 'Battery level',
        type: 'sensor', icon: 'mdi:battery', state: 80, device_class: 'battery',
        unit_of_measurement: '%', state_class: 'measurement', entity_category: 'diagnostic'});
    eq('update payload', updateSensorData({screen_locked: 1, battery_state: 'charging'}), [
        {unique_id: 'screen_locked', type: 'binary_sensor', icon: 'mdi:monitor-lock', state: true},
        {unique_id: 'battery_state', type: 'sensor', icon: 'mdi:battery-charging', state: 'charging'},
    ]);
}

/** A system bus with a fake logind: Inhibit returns a temporary file. */
function fakeLogindBus() {
    const bus = {
        signals: [], inhibits: 0,
        signal_subscribe(...args) {
            this.signals.push(args[6]);
            return this.signals.length;
        },
        signal_unsubscribe() {},
        call_with_unix_fd_list(...args) {
            this.inhibits++;
            const callback = args[args.length - 1];
            const [fd] = GLib.file_open_tmp(null);
            const fdList = Gio.UnixFDList.new();
            fdList.append(fd);
            GLib.close(fd);
            const connection = {
                call_with_unix_fd_list_finish: () => [new GLib.Variant('(h)', [0]), fdList],
            };
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                callback(connection, null);
                return GLib.SOURCE_REMOVE;
            });
        },
        emit(sleeping) {
            this.signals.forEach(cb => cb(null, null, null, null, null, new GLib.Variant('(b)', [sleeping])));
        },
    };
    return bus;
}

async function sleepMonitorTests() {
    const bus = fakeLogindBus();
    const monitor = new SleepMonitor({bus});
    await until(() => monitor.inhibiting);
    check('inhibitor taken', monitor.inhibiting);
    let sent = false;
    monitor.onSleep(() => wait(100).then(() => {
        sent = true;
    }));
    let woken = 0;
    monitor.onWake(() => woken++);
    bus.emit(true);
    check('still inhibiting while sending', monitor.inhibiting && !sent);
    await until(() => !monitor.inhibiting);
    check('released after sending', sent);
    bus.emit(false);
    await until(() => monitor.inhibiting);
    eq('woken and inhibitor taken again', [woken, bus.inhibits], [1, 2]);

    // A callback that hangs does not block the sleep for long.
    monitor.onSleep(() => new Promise(() => {}));
    const start = Date.now();
    bus.emit(true);
    await until(() => !monitor.inhibiting, MAX_SLEEP_DELAY_MS + 2000);
    check('sleep delayed at most', !monitor.inhibiting && Date.now() - start < MAX_SLEEP_DELAY_MS + 1000);
    monitor.destroy();
}

function configFileTests() {
    const make = memorySettings;
    const a = make();
    a.set_strv('panel-entities', ['sensor.a']);
    a.set_string('entity-overrides', '{"sensor.a":{"name":"A"}}');
    a.set_string('access-token', 'secret');
    a.set_string('camera-mode', 'snapshot');
    a.set_int('decimal-places', 2);
    const text = exportConfig(a);
    check('token not exported', !text.includes('secret'));
    const b = make();
    const {applied, skipped} = importConfig(b, text);
    check('import applied', applied.includes('panel-entities') && skipped.length === 0, skipped.join(','));
    eq('imported values', [b.get_strv('panel-entities'), b.get_string('entity-overrides'),
        b.get_string('camera-mode'), b.get_int('decimal-places'), b.get_string('access-token')],
    [['sensor.a'], '{"sensor.a":{"name":"A"}}', 'snapshot', 2, '']);
    const data = JSON.parse(text);
    data.settings['camera-mode'] = 'nope';
    data.settings['decimal-places'] = 'two';
    data.settings['unknown-key'] = 1;
    data.settings['access-token'] = 'x';
    const c = make();
    const result = importConfig(c, JSON.stringify(data));
    eq('bad values skipped', result.skipped.sort(), ['access-token', 'camera-mode', 'decimal-places', 'unknown-key']);
    check('others imported', c.get_strv('panel-entities')[0] === 'sensor.a' && c.get_string('access-token') === '');
    let failed = false;
    try {
        importConfig(c, '{"hello": 1}');
    } catch {
        failed = true;
    }
    check('foreign file refused', failed);

    // Only the values that differ from the default, JSON settings as JSON,
    // nothing proper to this computer.
    const d = make();
    d.set_string('entity-overrides', '{"sensor.b":{"name":"B","icon":"x"},"sensor.a":{}}');
    d.set_string('mobile-app-registration', '{"webhook_id":"secret"}');
    d.set_string('mobile-app-device-name', 'laptop');
    d.set_int('decimal-places', -1); // The default.
    const written = JSON.parse(exportConfig(d));
    eq('file content', written, {
        format: 'ha-companion-settings',
        version: 2,
        settings: {'entity-overrides': {'sensor.a': {}, 'sensor.b': {icon: 'x', name: 'B'}}},
    });
    const e = make();
    e.set_strv('home-ssids', ['Home']);
    e.set_string('mobile-app-device-name', 'desktop');
    importConfig(e, exportConfig(d), {resetMissing: true});
    eq('reset missing', [e.get_strv('home-ssids'), e.get_string('mobile-app-device-name'),
        JSON.parse(e.get_string('entity-overrides'))['sensor.b'].name], [[], 'desktop', 'B']);

    // After an import, the settings object still writes at once.
    e.set_int('decimal-places', 3);
    check('no pending change after an import', !e.has_unapplied);
    const other = new Gio.Settings({settings_schema: e.settings_schema, backend: e.backend});
    eq('written after an import', other.get_int('decimal-places'), 3);

    // The option that accepts invalid certificates stays on each computer.
    const f = make();
    f.set_boolean('allow-insecure-tls', true);
    check('insecure TLS not exported', !exportConfig(f).includes('allow-insecure-tls'));
    const g = make();
    const insecure = importConfig(g, JSON.stringify({format: 'ha-companion-settings', version: 2,
        settings: {'allow-insecure-tls': true, 'internal-url': 'https://ha'}}), {resetMissing: true});
    eq('insecure TLS not imported', [g.get_boolean('allow-insecure-tls'), insecure.skipped,
        g.get_string('internal-url')], [false, ['allow-insecure-tls'], 'https://ha']);
    f.set_boolean('allow-insecure-tls', true);
    importConfig(f, exportConfig(g), {resetMissing: true});
    eq('insecure TLS kept by an import', f.get_boolean('allow-insecure-tls'), true);
}

async function configSyncTests() {
    const dir = GLib.dir_make_tmp('ha-config-XXXXXX');
    const path = `${dir}/sub/config.json`;
    const file = Gio.File.new_for_path(path);
    const read = () => JSON.parse(new TextDecoder().decode(file.load_contents(null)[1]));
    const writeFile = text => file.replace_contents(new TextEncoder().encode(text), null, false,
        Gio.FileCreateFlags.NONE, null);
    eq('default path', configFilePath('').endsWith('/ha-companion/config.json'), true);
    eq('home path', configFilePath('~/x.json'), `${GLib.get_home_dir()}/x.json`);

    // Created from the settings.
    const s = memorySettings();
    s.set_string('config-file', path);
    s.set_strv('panel-entities', ['sensor.a']);
    const errors = [];
    let sync = new ConfigSync({settings: s, onError: (_p, message) => errors.push(message)});
    await wait(500);
    eq('file created', read().settings, {'panel-entities': ['sensor.a']});

    // A change of the settings rewrites it.
    s.set_int('decimal-places', 3);
    await wait(600);
    eq('file updated', read().settings, {'decimal-places': 3, 'panel-entities': ['sensor.a']});

    // A change of the file is applied, missing keys back to default.
    writeFile('{"format": "ha-companion-settings", "version": 2, "settings": {"panel-entities": ["sensor.b"]}}');
    await wait(800);
    eq('file applied', [s.get_strv('panel-entities'), s.get_int('decimal-places')], [['sensor.b'], -1]);
    eq('hand layout kept', new TextDecoder().decode(file.load_contents(null)[1]).startsWith('{"format"'), true);

    // A broken file is reported and never overwritten.
    writeFile('{oops');
    await wait(800);
    s.set_int('decimal-places', 2);
    await wait(600);
    eq('broken file kept', new TextDecoder().decode(file.load_contents(null)[1]), '{oops');
    check('broken file reported', errors.length === 1, errors.join(';'));

    // Changes made while the extension was off.
    writeFile(exportConfig(s));
    await wait(800);
    sync.destroy();
    s.set_strv('menu-entities', ['light.x']);
    sync = new ConfigSync({settings: s, onError: () => {}});
    await wait(500);
    eq('settings changed while off', read().settings['menu-entities'], ['light.x']);
    sync.destroy();
    const fileOnly = read();
    fileOnly.settings['menu-entities'] = ['light.y'];
    writeFile(JSON.stringify(fileOnly));
    sync = new ConfigSync({settings: s, onError: () => {}});
    await wait(500);
    eq('file changed while off', s.get_strv('menu-entities'), ['light.y']);
    sync.destroy();
}

function historyTests() {
    check('numeric sensor', isNumericEntity('sensor.t', {state: '21.5'}));
    check('text sensor', !isNumericEntity('sensor.t', {state: 'abc'}) && !isNumericEntity('sensor.t', {state: ''}));
    check('light not numeric', !isNumericEntity('light.x', {state: '1'}));
    eq('parse compressed', parseHistory({'sensor.t': [{s: '2', lu: 20}, {s: '1', lu: 10, lc: 10},
        {s: 'unavailable', lu: 30}]}, 'sensor.t'), [{t: 10, v: 1}, {t: 20, v: 2}]);
    eq('parse long form', parseHistory({'sensor.t': [{state: '3', last_updated: '1970-01-01T00:00:05Z'}]}, 'sensor.t'),
        [{t: 5, v: 3}]);
    eq('parse missing', parseHistory({}, 'sensor.t'), []);

    // Long histories are thinned, keeping the peaks and the last value.
    const many = Array.from({length: 20000}, (_v, i) => ({t: i, v: i === 12345 ? 1000 : i === 777 ? -1000 : i % 7}));
    const thin = thinPoints(many);
    check('thinned', thin.length <= 402 && thin.length >= 200, `${thin.length}`);
    check('thinned keeps the peaks', thin.some(p => p.v === 1000) && thin.some(p => p.v === -1000));
    check('thinned sorted', thin.every((p, i) => i === 0 || p.t > thin[i - 1].t));
    eq('thinned keeps the ends', [thin[0].t, thin[thin.length - 1].t], [0, 19999]);
    eq('short history kept', thinPoints(many.slice(0, 50)).length, 50);
    check('parse thins', parseHistory({'sensor.t': many.map(p => ({s: `${p.v}`, lu: p.t}))}, 'sensor.t').length <= 402);

    // Images: known formats only, decoded at the shown width.
    eq('jpeg type', imageType(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0])), 'jpeg');
    eq('png type', imageType(new Uint8Array([0x89, 0x50, 0x4E, 0x47])), 'png');
    eq('svg refused', imageType(new TextEncoder().encode('<svg xmlns="x"/>')), null);
    let refused = false;
    try {
        decodeImage(new TextEncoder().encode('<svg xmlns="x"/>'), 100);
    } catch {
        refused = true;
    }
    check('unknown image refused', refused);
    // A 1x1 PNG.
    const png = GLib.base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
    const decoded = decodeImage(png, 40);
    eq('image decoded at the width', [decoded.get_width(), decoded.get_height()], [40, 40]);
    const command = historyCommand(['sensor.t'], 24, Date.parse('2026-11-30T12:00:00Z'));
    eq('history command', [command.type, command.start_time, command.minimal_response],
        ['history/history_during_period', '2026-11-29T12:00:00.000Z', true]);
    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 72, 22);
    const cr = new Cairo.Context(surface);
    paintSparkline(cr, 72, 22, [{t: 0, v: 1}, {t: 50, v: 3}, {t: 80, v: 3}], 0, 100, [1, 1, 1]);
    paintSparkline(cr, 72, 22, [{t: 0, v: 1}, {t: 50, v: 1}], 0, 100, [1, 1, 1]);
    cr.$dispose();
    check('sparkline painted', true);
}

function mjpegTests() {
    const jpeg = n => [0xFF, 0xD8, n, 0xFF, 0x00, n, 0xFF, 0xD9];
    const enc = t => [...new TextEncoder().encode(t)];
    const stream = [
        ...enc('--frameboundary\r\nContent-Type: image/jpeg\r\n\r\n'), ...jpeg(1), 13, 10,
        ...enc('--frameboundary\r\nContent-Type: image/jpeg\r\n\r\n'), ...jpeg(2), 13, 10,
        ...enc('--frameboundary\r\n\r\n'), ...jpeg(3),
    ];
    // Whole stream at once
    let parser = new MjpegParser();
    eq('mjpeg frames', parser.push(Uint8Array.from(stream)).map(f => f[2]), [1, 2, 3]);
    eq('mjpeg frame bytes', [...new MjpegParser().push(Uint8Array.from(jpeg(7)))[0]], jpeg(7));
    // Byte by byte (markers split between chunks)
    parser = new MjpegParser();
    const found = [];
    for (const b of stream)
        found.push(...parser.push(Uint8Array.from([b])).map(f => f[2]));
    eq('mjpeg byte by byte', found, [1, 2, 3]);
    // Incomplete image kept for the next chunk
    parser = new MjpegParser();
    eq('mjpeg partial', parser.push(Uint8Array.from(jpeg(4).slice(0, 5))).length, 0);
    eq('mjpeg completed', parser.push(Uint8Array.from(jpeg(4).slice(5))).map(f => f[2]), [4]);
}

function mdiTests() {
    const repo = GLib.path_get_dirname(GLib.path_get_dirname(
        GLib.filename_from_uri(import.meta.url)[0]));
    const cache = GLib.dir_make_tmp('ha-companion-test-XXXXXX');
    setMdiDir(GLib.build_filenamev([repo, 'icons', 'mdi']), cache);

    check('mdi list loaded', listMdiIcons().length > 5000);
    const bulb = getMdiIcon('mdi:lightbulb');
    const path = bulb?.get_file().get_path() ?? '';
    check('mdi icon is a symbolic file', path.endsWith('/mdi-lightbulb-symbolic.svg'), path);
    const svg = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    check('mdi svg has the path', svg.includes('<path') && svg.includes('d="M12,2'), svg);
    eq('mdi unknown icon', getMdiIcon('mdi:does-not-exist'), null);
    eq('mdi invalid name', getMdiIcon('mdi:../../etc'), null);

    const iconPath = icon => icon.get_file?.()?.get_path() ?? icon.get_names?.()[0];
    const fromHa = getEntityIcon('light.kitchen', {state: 'on', attributes: {icon: 'mdi:ceiling-light'}});
    check('entity icon from HA attribute', iconPath(fromHa).endsWith('mdi-ceiling-light-symbolic.svg'), iconPath(fromHa));
    const custom = getEntityIcon('light.kitchen', {state: 'on', attributes: {icon: 'mdi:ceiling-light'}},
        {'light.kitchen': {icon: 'mdi:lamp'}});
    check('custom mdi icon wins', iconPath(custom).endsWith('mdi-lamp-symbolic.svg'), iconPath(custom));
    const themed = getEntityIcon('light.kitchen', {state: 'on', attributes: {icon: 'mdi:ceiling-light'}},
        {'light.kitchen': {icon: 'night-light-symbolic'}});
    eq('custom theme icon wins over HA icon', iconPath(themed), 'night-light-symbolic');
    const unknown = getEntityIcon('light.kitchen', {state: 'on', attributes: {icon: 'mdi:nope'}});
    check('unknown mdi icon falls back', !unknown.get_file, String(unknown));

    unloadMdi();
    GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(cache)}`);
}

function soundTests() {
    eq('theme sound', normalizeSound(' bell '), 'bell');
    eq('file sound', normalizeSound('/tmp/a.ogg'), '/tmp/a.ogg');
    eq('invalid sounds', [normalizeSound(''), normalizeSound('a b'), normalizeSound('~/'), normalizeSound(3)],
        [null, null, null, null]);
    check('is file', isSoundFile('~/x.oga') && !isSoundFile('bell'));
    eq('labels', [soundLabel('message-new-instant'), soundLabel('/x/door_bell.ogg')],
        ['Message new instant', 'Door bell']);

    // A theme inheriting another one, then freedesktop.
    const root = GLib.dir_make_tmp('ha-sounds-XXXXXX');
    const write = (path, text = '') => {
        const full = GLib.build_filenamev([root, path]);
        GLib.mkdir_with_parents(GLib.path_get_dirname(full), 0o755);
        GLib.file_set_contents(full, text);
        return full;
    };
    write('Mine/index.theme', '[Sound Theme]\nName=Mine\nInherits=Base\n');
    const own = write('Mine/stereo/bell.oga');
    write('Mine/stereo/readme.txt');
    write('Base/stereo/complete.ogg');
    write('Base/stereo/bell.oga');
    const fallback = write('freedesktop/stereo/dialog-warning.oga');
    const dirs = [root];
    eq('theme chain', themeChain('Mine', dirs), ['Mine', 'Base', 'freedesktop']);
    eq('theme sounds', listThemeSounds('Mine', dirs), ['bell', 'complete', 'dialog-warning']);
    eq('own sound first', findSoundFile('bell', 'Mine', dirs), own);
    eq('inherited sound', findSoundFile('dialog-warning', 'Mine', dirs), fallback);
    eq('missing sound', findSoundFile('nope', 'Mine', dirs), null);
    eq('sound file', findSoundFile(own, 'Mine', dirs), own);
    eq('unknown theme', themeChain('Other', dirs), ['Other', 'freedesktop']);
    GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(root)}`);
}

const loop = new GLib.MainLoop(null, false);
function ruleTests() {
    const states = {
        'sensor.t': {state: '27'}, 'binary_sensor.m': {state: 'on'}, 'light.k': {state: 'off'},
    };
    const get = id => states[id];
    const id = 'sensor.t';

    // Migration of an entry of older versions.
    const old = {
        name: 'Salon',
        match: 'any', conditions: [{entity: 'binary_sensor.m', op: 'eq', value: 'on'}],
        visibleFor: 30, notify: true, popup: true,
        stateLabels: [{op: 'gt', value: '30', text: 'Hot'}],
        colors: {icon: '#3584e4', rules: [{op: 'gt', value: '25', text: '#e01b24'}]},
        changeEffect: 'breathing', effectColor: '#3584e4', effectDuration: 5,
        effectRules: [{op: 'gt', value: '25', changeEffect: 'blink', effectColor: '#e01b24', effectDuration: 0}],
        panelClick: {type: 'toggle'},
    };
    const {entry, changed} = migrateEntry(old, id);
    check('migrated', changed);
    eq('legacy fields removed', Object.keys(entry).sort(), ['name', 'panelClick', 'rules', 'visibility']);
    eq('visibility by rules', entry.visibility, 'rules');
    eq('display rule', entry.rules[0], {match: 'any', conditions: old.conditions,
        places: ['panel', 'menu'], show: 30, notify: true, card: 0});
    eq('text rule', entry.rules[1], {match: 'all', conditions: [{entity: id, op: 'gt', value: '30'}],
        places: ['panel', 'menu'], text: 'Hot'});
    eq('color rule keeps base icon', entry.rules[2].color, {icon: '#3584e4', text: '#e01b24'});
    eq('base color rule', entry.rules[3], {match: 'all', conditions: [], places: ['panel', 'menu'],
        color: {icon: '#3584e4', text: ''}});
    eq('effect rule', entry.rules[4].effect, {type: 'blink', color: '#e01b24', duration: 0});
    eq('default effect on change', [entry.rules[5].conditions[0].op, entry.rules[5].places,
        entry.rules[5].effect.type], ['changed', ['panel'], 'breathing']);
    check('migrated once', !migrateEntry(entry, id).changed);
    check('nothing to migrate', !migrateEntry({name: 'x'}, id).changed);
    // Old fields next to rules (a file edited by hand) are only removed.
    const mixed = migrateEntry({name: 'x', rules: [], notify: true, conditions: []}, id);
    eq('old fields removed next to rules', [mixed.changed, mixed.entry], [true, {name: 'x', rules: []}]);
    eq('menu with its own conditions', legacyRules({menuOwn: true,
        conditions: [{entity: 'binary_sensor.m', op: 'eq', value: 'on'}]}, id).rules
        .map(r => [r.places, r.conditions.length]), [[['panel'], 1], [['menu'], 0]]);
    eq('own menu colors', legacyRules({menuOwn: true, colors: {icon: '#111111'},
        menuColors: {text: '#222222'}}, id).rules.map(r => [r.places, r.color]),
    [[['panel'], {icon: '#111111', text: ''}], [['menu'], {icon: '', text: '#222222'}]]);
    const all = migrateRules({a: {name: 'x'}, 'sensor.t': old});
    check('migrate all', all.changed && all.overrides.a.name === 'x' && all.overrides['sensor.t'].rules.length === 6);

    // Evaluation: entries of older versions work without migration.
    const rules = getRules(old, id);
    check('shown by rules (legacy)', shownByRules(old, id) && !shownByRules({name: 'x'}, id));
    eq('colors', ruleColors(rules, 'panel', get), {icon: '#3584e4', text: '#e01b24'});
    eq('text not met', ruleText(rules, 'panel', get), null);
    states['sensor.t'] = {state: '31'};
    eq('text met', ruleText(rules, 'menu', get), 'Hot');
    eq('effect by value', ruleEffect(rules, get, new Set([id])).type, 'blink');
    states['sensor.t'] = {state: '20'};
    eq('default effect on change', ruleEffect(rules, get, new Set([id])).type, 'breathing');
    eq('no effect without change', ruleEffect(rules, get, new Set()), null);
    eq('base colors', ruleColors(rules, 'menu', get), {icon: '#3584e4', text: null});
    check('has effect', rulesHaveEffect(rules) && !rulesHaveEffect(getRules({name: 'x'}, id)));
    const placed = getRules({rules: [{conditions: [], places: ['menu'], color: {icon: '#123456'}}]}, id);
    eq('place of a rule', [ruleColors(placed, 'panel', get).icon, ruleColors(placed, 'menu', get).icon],
        [null, '#123456']);
    // Each action has its own places; the places of a whole rule (older
    // versions) become the places of each action.
    eq('places of a rule become those of its actions', placed[0].where, {color: ['menu']});
    const split = getRules({rules: [{conditions: [], show: 0, color: {icon: '#123456'}, text: 'Hi',
        where: {text: ['panel'], color: ['panel', 'menu']}}]}, id);
    eq('places per action', split[0].where, {show: ['panel', 'menu'], color: ['panel', 'menu'], text: ['panel']});
    eq('text in the top bar only', [ruleText(split, 'panel', get), ruleText(split, 'menu', get)], ['Hi', null]);
    eq('color in both', [ruleColors(split, 'panel', get).icon, ruleColors(split, 'menu', get).icon],
        ['#123456', '#123456']);
    check('shown in a place', appliesIn(split[0], 'show', 'menu') && !appliesIn(split[0], 'effect', 'panel'));
    eq('effect of a rule out of the top bar dropped', getRules({rules: [
        {conditions: [], places: ['menu'], effect: {type: 'blink'}}]}, id)[0].effect, undefined);
    eq('effect kept with places per action', getRules({rules: [
        {conditions: [], where: {text: ['menu']}, text: '', effect: {type: 'blink'}}]}, id)[0].effect.type, 'blink');
    eq('no effect wins', ruleEffect(getRules({rules: [
        {conditions: [], effect: {type: ''}}, {conditions: [], effect: {type: 'blink'}},
    ]}, id), get, new Set()), null);
    check('any of', isRuleMet(getRules({rules: [{match: 'any', conditions: [
        {entity: 'light.k', op: 'eq', value: 'on'}, {entity: 'binary_sensor.m', op: 'eq', value: 'on'},
    ]}]}, id)[0], get));
    eq('sound kept', getRules({rules: [{conditions: [], sound: 'bell'}]}, id)[0].sound, 'bell');
    eq('sound file kept', getRules({rules: [{conditions: [], sound: '~/a.ogg'}]}, id)[0].sound, '~/a.ogg');
    check('invalid sound dropped', !('sound' in getRules({rules: [{conditions: [], sound: '../x'}]}, id)[0]));
    eq('invalid rules dropped', getRules({rules: [null, {conditions: [{entity: 'x', op: 'eq'}]}]}, id)
        .map(r => r.conditions.length), [0]);
    eq('rule entities', getRuleEntities({'sensor.t': old}, cardEntities).sort(),
        ['binary_sensor.m', 'sensor.t']);

    // Cards.
    eq('default camera', defaultBlocks('camera.e', {state: 'idle'}), [{type: 'camera', entity: 'camera.e'}]);
    eq('default graph', defaultBlocks('sensor.t', {state: '20'})[0].type, 'graph');
    eq('default entity', defaultBlocks('light.k', {state: 'on'}), [{type: 'entities', entities: ['light.k']}]);
    const card = getCard({card: {width: 50, blocks: [{type: 'camera', entity: 'camera.e'},
        {type: 'graph', hours: 999}, {type: 'nope'}, {type: 'entities', entities: ['light.k', 'bad id']}]}},
    'binary_sensor.m');
    eq('card blocks', card.blocks, [{type: 'camera', entity: 'camera.e'},
        {type: 'graph', entity: 'binary_sensor.m', hours: 168}, {type: 'entities', entities: ['light.k']}]);
    eq('card width', [card.width, card.custom], [400, true]);
    eq('card entities', cardEntities({card: {blocks: [{type: 'camera', entity: 'camera.e'},
        {type: 'graph'}]}}, 'binary_sensor.m'), ['camera.e']);
}

pureTests();
ruleTests();
treeTests();
mjpegTests();
displayTimeTests();
shortcutTests();
clickTests();
completionTests();
assistTests();
entityListTests();
effectTests();
configFileTests();
pcSensorTests();
historyTests();
mdiTests();
soundTests();
clientTests().then(() => mobileAppTests()).then(() => sleepMonitorTests()).then(() => configSyncTests()).catch(e => {
    failures++;
    print(`FAIL exception ${e}\n${e.stack}`);
}).finally(() => loop.quit());
loop.run();
print(failures ? `${failures} failure(s)` : 'all tests passed');
System.exit(failures ? 1 : 0);

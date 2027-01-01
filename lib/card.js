// SPDX-License-Identifier: GPL-2.0-or-later
//
// The card of an entity: a small window that opens under the entity in the
// top bar, on a click or when a rule asks for it. Stored in
// entity-overrides:
//   "binary_sensor.entrance_motion": {
//     "card": {
//       "width": 420,
//       "blocks": [
//         {"type": "camera", "entity": "camera.entrance"},
//         {"type": "entities", "entities": ["light.entrance", "lock.front"]},
//         {"type": "graph", "entity": "binary_sensor.entrance_motion", "hours": 24},
//         {"type": "attributes", "entity": "binary_sensor.entrance_motion"}
//       ]
//     }
//   }
// Without "card", the card shows the camera of a camera, the graph of a
// numeric sensor, or the entity itself with its controls.

import {getDomain} from './entities.js';
import {isNumericEntity} from './history.js';

export const BLOCK_TYPES = Object.freeze(['camera', 'graph', 'entities', 'attributes']);
export const DEFAULT_CARD_WIDTH = 400;
export const MIN_CARD_WIDTH = 240;
export const MAX_CARD_WIDTH = 960;
export const DEFAULT_GRAPH_HOURS = 24;
export const MAX_GRAPH_HOURS = 168;

export const isEntityId = id => typeof id === 'string' && /^[a-z0-9_]+\.[a-z0-9_]+$/.test(id);

/** A block with valid fields only, or null. */
export function normalizeBlock(block, entityId) {
    if (!block || !BLOCK_TYPES.includes(block.type))
        return null;
    const entity = isEntityId(block.entity) ? block.entity : entityId;
    switch (block.type) {
    case 'camera':
    case 'attributes':
        return {type: block.type, entity};
    case 'graph': {
        const hours = Math.round(Number(block.hours));
        return {
            type: 'graph', entity,
            hours: Number.isFinite(hours) && hours > 0 ? Math.min(hours, MAX_GRAPH_HOURS)
                : DEFAULT_GRAPH_HOURS,
        };
    }
    case 'entities': {
        const ids = (Array.isArray(block.entities) ? block.entities : []).filter(isEntityId);
        return {type: 'entities', entities: ids.length ? [...new Set(ids)] : [entityId]};
    }
    }
    return null;
}

/** The blocks shown when the card is not set up. */
export function defaultBlocks(entityId, entity) {
    const domain = getDomain(entityId);
    if (domain === 'camera' || domain === 'image')
        return [{type: 'camera', entity: entityId}];
    if (isNumericEntity(entityId, entity))
        return [{type: 'graph', entity: entityId, hours: DEFAULT_GRAPH_HOURS}];
    return [{type: 'entities', entities: [entityId]}];
}

/**
 * The card of an entity.
 *
 * @param {object} entry entry of entity-overrides
 * @param {string} entityId
 * @param {object} [entity] its state, for the default blocks
 * @returns {{width: number, blocks: object[], custom: boolean}}
 */
export function getCard(entry, entityId, entity) {
    const spec = entry?.card;
    const blocks = (Array.isArray(spec?.blocks) ? spec.blocks : [])
        .map(block => normalizeBlock(block, entityId)).filter(Boolean);
    const width = Math.round(Number(spec?.width));
    return {
        width: Number.isFinite(width) && width >= MIN_CARD_WIDTH
            ? Math.min(width, MAX_CARD_WIDTH) : DEFAULT_CARD_WIDTH,
        blocks: blocks.length ? blocks : defaultBlocks(entityId, entity),
        custom: blocks.length > 0,
    };
}

/** The entities shown by the card of an entity (to follow them). */
export function cardEntities(entry, entityId) {
    if (!Array.isArray(entry?.card?.blocks))
        return [];
    const ids = new Set();
    for (const block of entry.card.blocks.map(b => normalizeBlock(b, entityId)).filter(Boolean)) {
        if (block.entities)
            block.entities.forEach(id => ids.add(id));
        else
            ids.add(block.entity);
    }
    ids.delete(entityId);
    return [...ids];
}

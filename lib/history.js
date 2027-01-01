// SPDX-License-Identifier: GPL-2.0-or-later
//
// History graphs of the numeric sensors of the menu, from the
// history/history_during_period command of Home Assistant.

const NUMERIC_DOMAINS = new Set(['sensor', 'number', 'input_number']);
const BINARY_VALUES = Object.freeze({
    on: 1, off: 0, home: 1, not_home: 0, open: 1, closed: 0, locked: 0, unlocked: 1,
    playing: 1, paused: 0, idle: 0, detected: 1, clear: 0,
});

/** Whether the history of an entity can be drawn as a graph. */
export function isNumericEntity(entityId, entity) {
    if (!NUMERIC_DOMAINS.has(entityId.split('.')[0]) || !entity)
        return false;
    return entity.state !== '' && Number.isFinite(Number(entity.state));
}

/**
 * The command fetching the history of entities.
 *
 * @param {string[]} entityIds
 * @param {number} hours
 * @param {number} now milliseconds since the epoch
 * @returns {object}
 */
export function historyCommand(entityIds, hours, now = Date.now()) {
    return {
        type: 'history/history_during_period',
        start_time: new Date(now - hours * 3600 * 1000).toISOString(),
        entity_ids: entityIds,
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
    };
}

/**
 * Numeric points of an entity in the result of the command. The result is
 * compressed: {entity_id: [{s: state, lu: seconds, lc?: seconds}, ...]};
 * older versions send {state, last_updated} objects. With `binary`, on/off
 * states (and the like) count as 1/0.
 *
 * @returns {{t: number, v: number}[]} t in seconds, sorted
 */
export function parseHistory(result, entityId, {binary = false} = {}) {
    const rows = result?.[entityId];
    if (!Array.isArray(rows))
        return [];
    const points = [];
    for (const row of rows) {
        const state = row?.s ?? row?.state;
        let time = row?.lu ?? row?.lc;
        if (time === undefined && row?.last_updated)
            time = Date.parse(row.last_updated) / 1000;
        // On/off states drawn as 1/0.
        const value = binary && state in BINARY_VALUES ? BINARY_VALUES[state] : Number(state);
        if (state === '' || state === null || !Number.isFinite(value) || !Number.isFinite(time))
            continue;
        points.push({t: time, v: value});
    }
    return thinPoints(points.sort((a, b) => a.t - b.t));
}

// A graph is a few hundred pixels wide at most.
const MAX_POINTS = 400;

/**
 * Fewer points for a graph, keeping the lowest and the highest of each
 * slice of time so that peaks stay visible.
 *
 * @param {{t: number, v: number}[]} points sorted by time
 * @param {number} [max] about the number of points kept
 * @returns {{t: number, v: number}[]}
 */
export function thinPoints(points, max = MAX_POINTS) {
    if (points.length <= max)
        return points;
    const start = points[0].t;
    const span = points[points.length - 1].t - start || 1;
    const buckets = Math.max(1, Math.floor(max / 2));
    const kept = [];
    let bucket = -1, low = null, high = null;
    const flush = () => {
        if (!low)
            return;
        if (low === high)
            kept.push(low);
        else
            kept.push(...[low, high].sort((a, b) => a.t - b.t));
    };
    for (const point of points) {
        const index = Math.min(buckets - 1, Math.floor((point.t - start) / span * buckets));
        if (index !== bucket) {
            flush();
            bucket = index;
            low = high = point;
        } else {
            if (point.v < low.v)
                low = point;
            if (point.v >= high.v)
                high = point;
        }
    }
    flush();
    // The last value is the one that lasts until now.
    if (kept[kept.length - 1] !== points[points.length - 1])
        kept.push(points[points.length - 1]);
    return kept;
}

/**
 * Draws a step graph of the points between start and end (seconds), the
 * last value lasting until end.
 *
 * @param {object} cr Cairo context
 * @param {number} width
 * @param {number} height
 * @param {{t: number, v: number}[]} points
 * @param {number} start
 * @param {number} end
 * @param {number[]} rgb color, 0..1
 */
export function paintSparkline(cr, width, height, points, start, end, rgb) {
    if (points.length === 0 || end <= start)
        return;
    let min = Infinity, max = -Infinity;
    for (const {v} of points) {
        min = Math.min(min, v);
        max = Math.max(max, v);
    }
    if (max - min < 1e-9) {
        min -= 1;
        max += 1;
    }
    const pad = 2;
    const x = t => Math.min(width, Math.max(0, (t - start) / (end - start) * width));
    const y = v => pad + (1 - (v - min) / (max - min)) * (height - 2 * pad);

    cr.moveTo(x(points[0].t), y(points[0].v));
    for (let i = 1; i < points.length; i++) {
        cr.lineTo(x(points[i].t), y(points[i - 1].v));
        cr.lineTo(x(points[i].t), y(points[i].v));
    }
    cr.lineTo(width, y(points[points.length - 1].v));

    // Area under the line, then the line.
    const path = cr.copyPath();
    cr.lineTo(width, height);
    cr.lineTo(x(points[0].t), height);
    cr.closePath();
    cr.setSourceRGBA(...rgb, 0.15);
    cr.fill();
    cr.appendPath(path);
    cr.setSourceRGBA(...rgb, 0.85);
    cr.setLineWidth(1.5);
    cr.stroke();
}

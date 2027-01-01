// SPDX-License-Identifier: GPL-2.0-or-later
//
// Splits an MJPEG stream (multipart/x-mixed-replace, as served by
// /api/camera_proxy_stream of Home Assistant) into JPEG images.
//
// The boundaries and headers of the parts are ignored: Home Assistant and
// cameras do not all follow the multipart format, so the images are found
// by their start (FF D8) and end (FF D9) markers.

// More than any camera image; a stream without end marker is dropped there.
const MAX_BUFFER = 8 * 1024 * 1024;

export class MjpegParser {
    constructor() {
        this._buffer = new Uint8Array(0);
        this._start = -1;
        this._searchFrom = 0;
    }

    /**
     * Adds received data.
     *
     * @param {Uint8Array} data
     * @returns {Uint8Array[]} the complete images found
     */
    push(data) {
        if (data.length === 0)
            return [];
        const buffer = new Uint8Array(this._buffer.length + data.length);
        buffer.set(this._buffer);
        buffer.set(data, this._buffer.length);
        this._buffer = buffer;

        const frames = [];
        for (;;) {
            if (this._start < 0) {
                this._start = this._find(0xD8, this._searchFrom);
                if (this._start < 0) {
                    // Keep a possible 0xFF at the end, it may start a marker.
                    this._drop(Math.max(0, this._buffer.length - 1));
                    break;
                }
                // Forget what comes before the image.
                this._buffer = this._buffer.slice(this._start);
                this._start = 0;
                this._searchFrom = 2;
            }
            const end = this._find(0xD9, this._searchFrom);
            if (end < 0) {
                this._searchFrom = Math.max(2, this._buffer.length - 1);
                if (this._buffer.length > MAX_BUFFER) {
                    // No end marker: not a JPEG stream, start over.
                    this._drop(this._buffer.length);
                }
                break;
            }
            frames.push(this._buffer.slice(this._start, end + 2));
            this._drop(end + 2);
        }
        return frames;
    }

    /** Index of the first 0xFF <marker> at or after `from`, or -1. */
    _find(marker, from) {
        const b = this._buffer;
        for (let i = Math.max(0, from); i < b.length - 1; i++) {
            if (b[i] === 0xFF && b[i + 1] === marker)
                return i;
        }
        return -1;
    }

    /** Forgets the first `count` bytes. */
    _drop(count) {
        this._buffer = this._buffer.slice(count);
        this._start = -1;
        this._searchFrom = 0;
    }
}

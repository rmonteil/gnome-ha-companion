// SPDX-License-Identifier: GPL-2.0-or-later
//
// Decodes the images received from Home Assistant (cameras, image
// entities) at the size they are shown.

import GdkPixbuf from 'gi://GdkPixbuf';

// Larger images are refused: they are decoded in the process of the shell.
const MAX_DIMENSION = 8192;

/**
 * The format of an image, from its first bytes. Only these formats are
 * decoded, whatever the other loaders installed on the computer.
 *
 * @param {Uint8Array} data
 * @returns {string|null} a GdkPixbuf format name
 */
export function imageType(data) {
    const starts = (...bytes) => bytes.every((byte, i) => data[i] === byte);
    if (starts(0xFF, 0xD8, 0xFF))
        return 'jpeg';
    if (starts(0x89, 0x50, 0x4E, 0x47))
        return 'png';
    if (starts(0x47, 0x49, 0x46, 0x38))
        return 'gif';
    if (starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45 &&
        data[10] === 0x42 && data[11] === 0x50)
        return 'webp';
    return null;
}

/**
 * Decodes an image, scaled to a width. The image is scaled while it is
 * decoded, which is much faster than decoding a full camera image first.
 *
 * @param {Uint8Array} data
 * @param {number} width in pixels
 * @returns {GdkPixbuf.Pixbuf}
 */
export function decodeImage(data, width) {
    const type = imageType(data);
    if (!type)
        throw new Error('unknown image format');
    const loader = GdkPixbuf.PixbufLoader.new_with_type(type);
    let tooLarge = false;
    let height = 0;
    loader.connect('size-prepared', (_loader, w, h) => {
        if (w <= 0 || h <= 0 || w > MAX_DIMENSION || h > MAX_DIMENSION) {
            tooLarge = true;
            loader.set_size(1, 1);
            return;
        }
        height = Math.max(1, Math.round(h * width / w));
        loader.set_size(width, height);
    });
    try {
        loader.write(data);
    } finally {
        try {
            loader.close();
        } catch {
            // Already reported by write().
        }
    }
    if (tooLarge)
        throw new Error('image too large');
    const pixbuf = loader.get_pixbuf();
    if (!pixbuf)
        throw new Error('empty image');
    // Some loaders only scale by simple ratios.
    return pixbuf.get_width() === width && pixbuf.get_height() === height
        ? pixbuf
        : pixbuf.scale_simple(width, height, GdkPixbuf.InterpType.BILINEAR);
}

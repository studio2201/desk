// SPDX-License-Identifier: GPL-3.0-or-later
// Desktop entry builders, thumbnail cache, network mount detection, and drop-target predicates.

import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import { is_desktop_trust_satisfied } from '../../../core/desktop/entry_rules.js';

const THUMB_CACHE = new Map();
const LAUNCHER_CACHE = new Map();
const PENDING_THUMBS = new Map();

export function clear_thumb_cache() {
    THUMB_CACHE.clear();
}

export function clear_entry_caches() {
    clear_thumb_cache();
    LAUNCHER_CACHE.clear();
    PENDING_THUMBS.clear();
}

export const NETWORK_SCHEMES = Object.freeze(new Set([
    'smb', 'cifs', 'sftp', 'ssh', 'ftp', 'ftps', 'nfs', 'dav', 'davs', 'afp',
]));

function square_pixbuf(pb) {
    if (!pb) return null;
    const [pw, ph] = [pb.get_width(), pb.get_height()];
    if (pw === ph) return pb;
    const side = Math.max(pw, ph);
    const sq = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, side, side);
    sq.fill(0x00000000);
    pb.copy_area(0, 0, pw, ph, sq, Math.floor((side - pw) / 2), Math.floor((side - ph) / 2));
    return sq;
}

function touch_thumb_lru(key) {
    const val = THUMB_CACHE.get(key);
    if (!val) return null;
    THUMB_CACHE.delete(key);
    THUMB_CACHE.set(key, val);
    return val;
}

function store_thumb_lru(key, sq) {
    if (THUMB_CACHE.has(key)) THUMB_CACHE.delete(key);
    else if (THUMB_CACHE.size >= 128) THUMB_CACHE.delete(THUMB_CACHE.keys().next().value);
    THUMB_CACHE.set(key, sq);
}

function load_thumb_async(img_path, cache_key, cancel, on_ready, fallback_path = null, fallback_key = null) {
    const waiters = PENDING_THUMBS.get(cache_key);
    if (waiters) {
        waiters.push(on_ready);
        return;
    }
    PENDING_THUMBS.set(cache_key, [on_ready]);
    const notify_all = (sq) => {
        const list = PENDING_THUMBS.get(cache_key) || [];
        PENDING_THUMBS.delete(cache_key);
        for (const cb of list) cb(sq);
    };
    Gio.File.new_for_path(img_path).read_async(GLib.PRIORITY_DEFAULT, cancel, (file, res) => {
        let stream;
        try {
            stream = file.read_finish(res);
        } catch (err) {
            const list = PENDING_THUMBS.get(cache_key) || [];
            PENDING_THUMBS.delete(cache_key);
            if (!cancel?.is_cancelled() && err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) && fallback_path) {
                for (const cb of list) load_thumb_async(fallback_path, fallback_key, cancel, cb);
            } else if (!cancel?.is_cancelled() && !err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                console.warn(`[seabed] Failed to open thumbnail ${img_path}: ${err.message}`);
            }
            return;
        }
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 128, 128, true, cancel, (_s, pres) => {
            try {
                stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
            } catch (err) {
                console.warn(`[seabed] Failed to close thumbnail stream: ${err.message}`);
            }
            if (cancel?.is_cancelled()) {
                PENDING_THUMBS.delete(cache_key);
                return;
            }
            try {
                const sq = square_pixbuf(GdkPixbuf.Pixbuf.new_from_stream_finish(pres));
                if (sq && !cancel?.is_cancelled()) {
                    store_thumb_lru(cache_key, sq);
                    notify_all(sq);
                } else PENDING_THUMBS.delete(cache_key);
            } catch (err) {
                PENDING_THUMBS.delete(cache_key);
                if (!cancel?.is_cancelled() && !err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    console.warn(`[seabed] Failed to decode thumbnail ${img_path}: ${err.message}`);
                }
            }
        });
    });
}

export function resolve_desktop_dir_path() {
    const special = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
    return special && special.trim().length > 0 ? special : GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
}

export function is_network_mount(mount) {
    try {
        return NETWORK_SCHEMES.has((mount?.get_root?.()?.get_uri_scheme?.() || '').toLowerCase());
    } catch (err) {
        console.warn(`[seabed] Failed to inspect mount URI scheme: ${err.message}`);
        return false;
    }
}

export function is_drop_target_entry(entry) {
    const k = entry?.kind;
    return k === 'folder' || k === 'home' || k === 'volume' || k === 'trash';
}

export function build_home_entry() {
    const home_path = GLib.get_home_dir();
    return {
        id: 'special:home', name: 'Home', uri: Gio.File.new_for_path(home_path).get_uri(), path: home_path,
        gicon: Gio.ThemedIcon.new('user-home'), kind: 'home', size: 0, mtime: 0,
        is_special: true, is_symlink: false, is_desktop_launcher: false, mount: null,
    };
}

export function build_trash_entry(has_trash) {
    return {
        id: 'special:trash', name: 'Trash', uri: 'trash:///', path: null,
        gicon: Gio.ThemedIcon.new(has_trash ? 'user-trash-full' : 'user-trash'), kind: 'trash',
        size: has_trash ? 1 : 0, mtime: 0, is_special: true, is_symlink: false, is_desktop_launcher: false, mount: null,
    };
}

export function build_volume_entry(mount) {
    const root = mount?.get_root?.();
    if (!root) return null;
    const uri = root.get_uri();
    return {
        id: `volume:${uri}`, name: mount.get_name() || 'Volume', uri, path: root.get_path(),
        gicon: mount.get_icon() || Gio.ThemedIcon.new('drive-harddisk'), kind: 'volume', size: 0, mtime: 0,
        is_special: true, is_symlink: false, is_desktop_launcher: false, mount,
    };
}

function resolve_entry_kind(is_dir, is_launcher, mime) {
    if (is_dir) {
        return 'folder';
    }
    if (is_launcher) {
        return 'launcher';
    }
    return mime || 'file';
}

function resolve_image_source(thumb, is_dir, mime, path, size) {
    if (thumb) return thumb;
    if (!is_dir && mime.startsWith('image/') && path && size > 0 && size <= 16777216) return path;
    return null;
}

export function parse_desktop_launcher(entry, path, mtime = null) {
    if (mtime !== null) {
        const cached = LAUNCHER_CACHE.get(path);
        if (cached && cached.mtime === mtime) {
            if (cached.name) entry.name = cached.name;
            if (cached.gicon) entry.gicon = cached.gicon;
            if (cached.link_url) entry.link_url = cached.link_url;
            return;
        }
    }
    let [parsed_name, parsed_gicon, parsed_url] = [null, null, null];
    try {
        const app = GioUnix.DesktopAppInfo.new_from_filename(path);
        if (app) {
            parsed_name = app.get_display_name() || null;
            parsed_gicon = app.get_icon() || null;
        } else {
            const kf = new GLib.KeyFile();
            if (kf.load_from_file(path, GLib.KeyFileFlags.NONE)) {
                const grp = GLib.KEY_FILE_DESKTOP_GROUP;
                if (kf.has_group(grp)) {
                    const keys = new Set(kf.get_keys(grp)[0]);
                    const dtype = keys.has('Type') ? kf.get_string(grp, 'Type').trim() : '';
                    const url = keys.has('URL') ? kf.get_string(grp, 'URL').trim() : '';
                    if (dtype === 'Link' && /^(https?|mailto|file|smb|sftp|ftp):/i.test(url)) {
                        parsed_url = url;
                        try {
                            parsed_name = kf.get_locale_string(grp, 'Name', null) || null;
                        } catch (_e) { /* keep entry.name when Name key is absent */ }
                        const icon_str = keys.has('Icon') ? kf.get_string(grp, 'Icon').trim() : '';
                        if (icon_str) parsed_gicon = Gio.Icon.new_for_string(icon_str);
                    }
                }
            }
        }
        if (parsed_name) entry.name = parsed_name;
        if (parsed_gicon) entry.gicon = parsed_gicon;
        if (parsed_url) entry.link_url = parsed_url;
        if (mtime !== null) {
            if (!LAUNCHER_CACHE.has(path) && LAUNCHER_CACHE.size >= 256) {
                LAUNCHER_CACHE.delete(LAUNCHER_CACHE.keys().next().value);
            }
            LAUNCHER_CACHE.set(path, { mtime, name: parsed_name, gicon: parsed_gicon, link_url: parsed_url });
        }
    } catch (err) {
        console.warn(`[seabed] Failed to parse desktop launcher ${path}: ${err.message}`);
    }
}

export function build_file_entry(child, info, raw_name, cancel, on_thumb_ready) {
    const path = child.get_path();
    const is_dir = info.get_file_type() === Gio.FileType.DIRECTORY;
    const is_launcher = !is_dir && raw_name.endsWith('.desktop') && path !== null;
    const mime = (info.get_content_type() || '').toLowerCase();
    const thumb = info.get_attribute_byte_string('thumbnail::path');
    const size = Number(info.get_size()) || 0;
    const mtime = Number(info.get_attribute_uint64('time::modified')) || 0;
    const trusted = is_launcher ? is_desktop_trust_satisfied(
        info.get_attribute_string('metadata::trusted'), info.get_attribute_uint32('unix::mode')) : true;
    const display_name = info.get_display_name() || raw_name;
    const gicon = info.get_icon() || Gio.ThemedIcon.new(is_dir ? 'folder' : 'text-x-generic');
    const entry = {
        id: `file:${child.get_uri()}`, name: display_name, uri: child.get_uri(), path, gicon, trusted,
        kind: resolve_entry_kind(is_dir, is_launcher, mime), size, mtime,
        is_special: false, is_symlink: Boolean(info.get_is_symlink()), is_desktop_launcher: is_launcher, mount: null,
    };
    const img_src = resolve_image_source(thumb, is_dir, mime, path, size);
    if (img_src) {
        const ckey = `${img_src}:${mtime}:${size}`;
        const fallback_img = thumb && !is_dir && mime.startsWith('image/') && path && size > 0 && size <= 16777216
            ? path : null;
        const fkey = fallback_img ? `${fallback_img}:${mtime}:${size}` : null;
        const cached = touch_thumb_lru(ckey) || (fkey ? touch_thumb_lru(fkey) : null);
        if (cached) entry.gicon = cached;
        else {
            load_thumb_async(img_src, ckey, cancel, (sq) => {
                entry.gicon = sq;
                on_thumb_ready?.(entry.id, sq);
            }, fallback_img, fkey);
        }
    } else if (is_launcher) {
        parse_desktop_launcher(entry, path, mtime);
    }
    return entry;
}

// SPDX-License-Identifier: GPL-3.0-or-later
// Desktop entry builders, thumbnail cache, network mount detection, and drop-target predicates.

import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import { is_desktop_trust_satisfied } from '../../../core/desktop/entry_rules.js';

const [THUMB_CACHE, LAUNCHER_CACHE, PENDING_THUMBS, THUMB_QUEUE] = [new Map(), new Map(), new Map(), []];
const MAX_THUMB_DECODES = 4;
let [_active_thumbs, _thumb_head] = [0, 0];

export function clear_thumb_cache() { THUMB_CACHE.clear(); }

export function clear_entry_caches() {
    clear_thumb_cache();
    LAUNCHER_CACHE.clear();
    PENDING_THUMBS.clear();
    THUMB_QUEUE.length = 0;
    _thumb_head = 0;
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

function finish_thumb_slot() {
    _active_thumbs = Math.max(0, _active_thumbs - 1);
    pump_thumb_queue();
}

function start_thumb_job({ img_path, cache_key, cancel, fallback_path, fallback_key }) {
    _active_thumbs += 1;
    const take_waiters = () => {
        const map = PENDING_THUMBS.get(cache_key);
        PENDING_THUMBS.delete(cache_key);
        return map || new Map();
    };
    Gio.File.new_for_path(img_path).read_async(GLib.PRIORITY_DEFAULT, cancel, (file, res) => {
        let stream;
        try {
            stream = file.read_finish(res);
        } catch (err) {
            const waiters = take_waiters();
            finish_thumb_slot();
            if (!cancel?.is_cancelled() && err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) && fallback_path) {
                for (const [eid, cb] of waiters.entries()) load_thumb_async(fallback_path, fallback_key, eid, cancel, cb);
            } else if (!cancel?.is_cancelled() && !err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                console.warn(`[desk] Failed to open thumbnail ${img_path}: ${err.message}`);
            }
            return;
        }
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 128, 128, true, cancel, (_s, pres) => {
            try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (err) {
                console.warn(`[desk] Failed to close thumbnail stream: ${err.message}`);
            }
            const waiters = take_waiters();
            finish_thumb_slot();
            if (cancel?.is_cancelled()) return;
            try {
                const sq = square_pixbuf(GdkPixbuf.Pixbuf.new_from_stream_finish(pres));
                if (sq && !cancel?.is_cancelled()) {
                    store_thumb_lru(cache_key, sq);
                    for (const cb of waiters.values()) cb(sq);
                }
            } catch (err) {
                if (!cancel?.is_cancelled() && !err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    console.warn(`[desk] Failed to decode thumbnail ${img_path}: ${err.message}`);
                }
            }
        });
    });
}

function pump_thumb_queue() {
    while (_active_thumbs < MAX_THUMB_DECODES && _thumb_head < THUMB_QUEUE.length) {
        const job = THUMB_QUEUE[_thumb_head];
        _thumb_head += 1;
        if (_thumb_head >= THUMB_QUEUE.length) { THUMB_QUEUE.length = 0; _thumb_head = 0; }
        if (job.cancel?.is_cancelled()) { PENDING_THUMBS.delete(job.cache_key); continue; }
        if (PENDING_THUMBS.has(job.cache_key)) start_thumb_job(job);
    }
}

function load_thumb_async(img_path, cache_key, entry_id, cancel, on_ready, fallback_path = null, fallback_key = null) {
    const waiters = PENDING_THUMBS.get(cache_key);
    if (waiters) { waiters.set(entry_id, on_ready); return; }
    PENDING_THUMBS.set(cache_key, new Map([[entry_id, on_ready]]));
    THUMB_QUEUE.push({ img_path, cache_key, cancel, fallback_path, fallback_key });
    pump_thumb_queue();
}

export function resolve_desktop_dir_path() {
    const special = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
    return special && special.trim().length > 0 ? special : GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
}

export function is_network_mount(mount) {
    try { return NETWORK_SCHEMES.has((mount?.get_root?.()?.get_uri_scheme?.() || '').toLowerCase()); }
    catch (err) { console.warn(`[desk] Failed to inspect mount URI scheme: ${err.message}`); return false; }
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

function parse_keyfile_launcher(bytes) {
    const kf = new GLib.KeyFile();
    kf.load_from_bytes(bytes, GLib.KeyFileFlags.NONE);
    const app = GioUnix.DesktopAppInfo.new_from_keyfile(kf);
    if (app) return { name: app.get_display_name() || null, gicon: app.get_icon() || null, link_url: null };
    const grp = GLib.KEY_FILE_DESKTOP_GROUP;
    const empty = { name: null, gicon: null, link_url: null };
    if (!kf.has_group(grp)) return empty;
    const keys = new Set(kf.get_keys(grp)[0]);
    const dtype = keys.has('Type') ? kf.get_string(grp, 'Type').trim() : '';
    const url = keys.has('URL') ? kf.get_string(grp, 'URL').trim() : '';
    if (dtype !== 'Link' || !/^(https?|mailto|file|smb|sftp|ftp):/i.test(url)) return empty;
    let [name, gicon] = [null, null];
    try { name = kf.get_locale_string(grp, 'Name', null) || null; } catch (_e) { /* keep filename */ }
    const icon_str = keys.has('Icon') ? kf.get_string(grp, 'Icon').trim() : '';
    if (icon_str) { try { gicon = Gio.Icon.new_for_string(icon_str); } catch (_e) { /* ignore */ } }
    return { name, gicon, link_url: url };
}

function apply_launcher_meta(entry, meta) {
    if (meta.name) entry.name = meta.name;
    if (meta.gicon) entry.gicon = meta.gicon;
    if (meta.link_url) entry.link_url = meta.link_url;
}

export function parse_desktop_launcher(entry, path, mtime = null, cancel = null, on_ready = null) {
    if (mtime !== null) {
        const cached = LAUNCHER_CACHE.get(path);
        if (cached && cached.mtime === mtime) {
            apply_launcher_meta(entry, cached);
            on_ready?.(entry, false);
            return;
        }
    }
    Gio.File.new_for_path(path).load_contents_async(cancel, (file, res) => {
        if (cancel?.is_cancelled()) return;
        try {
            const [, contents] = file.load_contents_finish(res);
            const meta = parse_keyfile_launcher(new GLib.Bytes(contents));
            apply_launcher_meta(entry, meta);
            if (mtime !== null) {
                if (!LAUNCHER_CACHE.has(path) && LAUNCHER_CACHE.size >= 256) {
                    LAUNCHER_CACHE.delete(LAUNCHER_CACHE.keys().next().value);
                }
                LAUNCHER_CACHE.set(path, { mtime, ...meta });
            }
            if (!cancel?.is_cancelled()) on_ready?.(entry, true);
        } catch (err) {
            if (!cancel?.is_cancelled() && !err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                console.warn(`[desk] Failed to parse desktop launcher ${path}: ${err.message}`);
            }
            if (!cancel?.is_cancelled()) on_ready?.(entry, false);
        }
    });
}

export function build_file_entry(child, info, raw_name, cancel, on_thumb_ready) {
    const path = child.get_path();
    const is_dir = info.get_file_type() === Gio.FileType.DIRECTORY;
    const is_launcher = !is_dir && raw_name.endsWith('.desktop') && path !== null;
    const mime = (info.get_content_type() || '').toLowerCase();
    const [thumb, size, mtime] = [
        info.get_attribute_byte_string('thumbnail::path'),
        Number(info.get_size()) || 0, Number(info.get_attribute_uint64('time::modified')) || 0,
    ];
    const trusted = is_launcher ? is_desktop_trust_satisfied(
        info.get_attribute_string('metadata::trusted'), info.get_attribute_uint32('unix::mode')) : true;
    const entry = {
        id: `file:${child.get_uri()}`, name: info.get_display_name() || raw_name, uri: child.get_uri(), path,
        gicon: info.get_icon() || Gio.ThemedIcon.new(is_dir ? 'folder' : 'text-x-generic'), trusted,
        kind: is_dir ? 'folder' : (is_launcher ? 'launcher' : (mime || 'file')), size, mtime,
        is_special: false, is_symlink: Boolean(info.get_is_symlink()), is_desktop_launcher: is_launcher, mount: null,
    };
    const is_img = !is_dir && mime.startsWith('image/') && path && size > 0 && size <= 16777216;
    const img_src = thumb || (is_img ? path : null);
    if (img_src) {
        const [ckey, fallback_img] = [`${img_src}:${mtime}:${size}`, thumb && is_img ? path : null];
        const fkey = fallback_img ? `${fallback_img}:${mtime}:${size}` : null;
        const cached = touch_thumb_lru(ckey) || (fkey ? touch_thumb_lru(fkey) : null);
        if (cached) entry.gicon = cached;
        else {
            load_thumb_async(img_src, ckey, entry.id, cancel, (sq) => {
                entry.gicon = sq; on_thumb_ready?.(entry.id, sq);
            }, fallback_img, fkey);
        }
    } else if (is_launcher && trusted) {
        parse_desktop_launcher(entry, path, mtime, cancel, (_e, async_ok) => {
            if (async_ok) on_thumb_ready?.(entry.id, entry.gicon, entry.name);
        });
    }
    return entry;
}

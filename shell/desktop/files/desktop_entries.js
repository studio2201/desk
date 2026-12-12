// SPDX-License-Identifier: GPL-3.0-or-later
// Desktop entry builders, thumbnail cache, network mount detection, and drop-target predicates.

import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import { is_desktop_trust_satisfied } from '../../../core/desktop/entry_rules.js';

const THUMB_CACHE = new Map();

export function clear_thumb_cache() {
    THUMB_CACHE.clear();
}

export const NETWORK_SCHEMES = Object.freeze(new Set([
    'smb', 'cifs', 'sftp', 'ssh', 'ftp', 'ftps', 'nfs', 'dav', 'davs', 'afp',
]));

function square_pixbuf(pb) {
    if (!pb) {
        return null;
    }
    const pw = pb.get_width();
    const ph = pb.get_height();
    if (pw === ph) {
        return pb;
    }
    const side = Math.max(pw, ph);
    const sq = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, side, side);
    sq.fill(0x00000000);
    pb.copy_area(0, 0, pw, ph, sq, Math.floor((side - pw) / 2), Math.floor((side - ph) / 2));
    return sq;
}

function get_cached_thumb(key) {
    return THUMB_CACHE.get(key);
}

function load_thumb_async(img_path, cache_key, cancel, on_ready) {
    Gio.File.new_for_path(img_path).read_async(GLib.PRIORITY_DEFAULT, cancel, (file, res) => {
        let stream;
        try {
            stream = file.read_finish(res);
        } catch (err) {
            if (!cancel?.is_cancelled()) {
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
                return;
            }
            try {
                const sq = square_pixbuf(GdkPixbuf.Pixbuf.new_from_stream_finish(pres));
                if (sq && !cancel?.is_cancelled()) {
                    if (THUMB_CACHE.size >= 128) {
                        THUMB_CACHE.delete(THUMB_CACHE.keys().next().value);
                    }
                    THUMB_CACHE.set(cache_key, sq);
                    on_ready(sq);
                }
            } catch (err) {
                if (!cancel?.is_cancelled() && !err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    console.warn(`[seabed] Failed to decode thumbnail ${img_path}: ${err.message}`);
                }
            }
        });
    });
}

export function load_square_image_gicon(img_path, fallback_file) {
    try {
        const sq = square_pixbuf(GdkPixbuf.Pixbuf.new_from_file_at_scale(img_path, 128, 128, true));
        if (sq) {
            return sq;
        }
    } catch (_e) {
        /* fallback to Gio.FileIcon when pixbuf decode is unsupported */
    }
    return Gio.FileIcon.new(fallback_file || Gio.File.new_for_path(img_path));
}

export function resolve_desktop_dir_path() {
    const special = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
    if (special && special.trim().length > 0) {
        return special;
    }
    return GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
}

export function is_network_mount(mount) {
    try {
        const root = mount?.get_root?.();
        return NETWORK_SCHEMES.has((root?.get_uri_scheme?.() || '').toLowerCase());
    } catch (err) {
        console.warn(`[seabed] Failed to inspect mount URI scheme: ${err.message}`);
        return false;
    }
}

export function is_drop_target_entry(entry) {
    return Boolean(entry &&
        (entry.kind === 'folder' || entry.kind === 'home' || entry.kind === 'volume' || entry.kind === 'trash'));
}

export function build_home_entry() {
    const home_path = GLib.get_home_dir();
    const home_file = Gio.File.new_for_path(home_path);
    return {
        id: 'special:home', name: 'Home', uri: home_file.get_uri(), path: home_path,
        gicon: Gio.ThemedIcon.new('user-home'), kind: 'home', size: 0, mtime: 0,
        is_special: true, is_symlink: false, is_desktop_launcher: false, mount: null,
    };
}

export function build_trash_entry(has_trash) {
    return {
        id: 'special:trash', name: 'Trash', uri: 'trash:///', path: null,
        gicon: Gio.ThemedIcon.new(has_trash ? 'user-trash-full' : 'user-trash'),
        kind: 'trash', size: has_trash ? 1 : 0, mtime: 0,
        is_special: true, is_symlink: false, is_desktop_launcher: false, mount: null,
    };
}

export function build_volume_entry(mount) {
    const root = mount?.get_root?.();
    if (!root) {
        return null;
    }
    const uri = root.get_uri();
    return {
        id: `volume:${uri}`, name: mount.get_name() || 'Volume', uri, path: root.get_path(),
        gicon: mount.get_icon() || Gio.ThemedIcon.new('drive-harddisk'),
        kind: 'volume', size: 0, mtime: 0,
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
    if (thumb && GLib.file_test(thumb, GLib.FileTest.IS_REGULAR)) {
        return thumb;
    }
    if (!is_dir && mime.startsWith('image/') && path && size > 0 && size <= 16777216) {
        return path;
    }
    return null;
}

export function parse_desktop_launcher(entry, path, display_name, fallback_gicon) {
    try {
        const app = GioUnix.DesktopAppInfo.new_from_filename(path);
        if (app) {
            entry.name = app.get_display_name() || display_name;
            entry.gicon = app.get_icon() || fallback_gicon;
            return;
        }
        const kf = new GLib.KeyFile();
        if (!kf.load_from_file(path, GLib.KeyFileFlags.NONE)) return;
        const grp = GLib.KEY_FILE_DESKTOP_GROUP;
        if (!kf.has_group(grp)) return;
        const keys = new Set(kf.get_keys(grp)[0]);
        const dtype = keys.has('Type') ? kf.get_string(grp, 'Type').trim() : '';
        const url = keys.has('URL') ? kf.get_string(grp, 'URL').trim() : '';
        if (dtype === 'Link' && url) {
            entry.link_url = url;
            try {
                entry.name = kf.get_locale_string(grp, 'Name', null) || display_name;
            } catch (_e) {
                /* keep display_name when Name key is absent */
            }
            const icon_str = keys.has('Icon') ? kf.get_string(grp, 'Icon').trim() : '';
            if (icon_str) entry.gicon = Gio.Icon.new_for_string(icon_str);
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
        const cached = get_cached_thumb(ckey);
        if (cached) {
            entry.gicon = cached;
        } else {
            entry.gicon = Gio.FileIcon.new(Gio.File.new_for_path(img_src));
            load_thumb_async(img_src, ckey, cancel, (sq) => {
                entry.gicon = sq;
                on_thumb_ready?.(entry.id, sq);
            });
        }
    } else if (is_launcher) {
        parse_desktop_launcher(entry, path, display_name, gicon);
    }
    return entry;
}

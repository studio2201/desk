// SPDX-License-Identifier: GPL-3.0-or-later
// Pure asynchronous GIO and FileOperations2 D-Bus file mutation operations.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const NAUTILUS_DBUS = Object.freeze([
    'org.gnome.Nautilus', '/org/gnome/Nautilus/FileOperations2', 'org.gnome.Nautilus.FileOperations2',
]);
const DBUS_UNAVAILABLE_CODES = Object.freeze([
    Gio.DBusError.SERVICE_UNKNOWN, Gio.DBusError.NAME_HAS_NO_OWNER,
    Gio.DBusError.UNKNOWN_METHOD, Gio.DBusError.UNKNOWN_OBJECT,
]);

export function is_dbus_unavailable_error(err) {
    return DBUS_UNAVAILABLE_CODES.some((code) => err?.matches?.(Gio.DBusError, code));
}

function is_cancelled_err(err, cancel) {
    return Boolean(cancel?.is_cancelled() || err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

export function create_new_folder_async(desk_path, on_done, cancel = null) {
    const desk_dir = Gio.File.new_for_path(desk_path);
    const try_idx = (idx) => {
        if (idx > 64 || cancel?.is_cancelled()) return;
        const candidate = desk_dir.get_child(idx === 1 ? 'New Folder' : `New Folder (${idx})`);
        candidate.make_directory_async(GLib.PRIORITY_DEFAULT, cancel, (f, res) => {
            try {
                if (f.make_directory_finish(res) && !cancel?.is_cancelled()) on_done?.();
            } catch (err) {
                if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) try_idx(idx + 1);
                else if (!is_cancelled_err(err, cancel)) {
                    console.warn(`[seabed] Failed to create folder ${candidate.get_path()}: ${err.message}`);
                }
            }
        });
    };
    try_idx(1);
}

function walk_dir_batches(dir, attrs, flags, batch_size, cancel, on_item, on_end) {
    dir.enumerate_children_async(attrs, flags, GLib.PRIORITY_DEFAULT, cancel, (src, eres) => {
        let enumerator;
        try {
            enumerator = src.enumerate_children_finish(eres);
        } catch (err) {
            if (!is_cancelled_err(err, cancel)) console.warn(`[seabed] Enumerate failed for ${dir.get_uri()}: ${err.message}`);
            on_end(false);
            return;
        }
        let ok = true;
        const step = () => {
            enumerator.next_files_async(batch_size, GLib.PRIORITY_DEFAULT, cancel, (esrc, nres) => {
                let infos = [];
                try {
                    infos = esrc.next_files_finish(nres) || [];
                } catch (err) {
                    if (!is_cancelled_err(err, cancel)) console.warn(`[seabed] Batch read failed: ${err.message}`);
                    ok = false;
                }
                if (cancel?.is_cancelled() || infos.length === 0) {
                    esrc.close_async(GLib.PRIORITY_DEFAULT, null, null);
                    on_end(!cancel?.is_cancelled() && ok);
                    return;
                }
                let left = infos.length;
                for (const info of infos) {
                    on_item(dir.get_child(info.get_name()), info, (item_ok) => {
                        ok = ok && item_ok;
                        if ((left -= 1) === 0) step();
                    });
                }
            });
        };
        step();
    });
}

function empty_trash_via_gio(batch_size, on_done, cancel) {
    const trash = Gio.File.new_for_uri('trash:///');
    walk_dir_batches(trash, 'standard::name', Gio.FileQueryInfoFlags.NONE, batch_size, cancel, (child, _info, next) => {
        child.delete_async(GLib.PRIORITY_DEFAULT, cancel, (df, dres) => {
            try {
                df.delete_finish(dres);
            } catch (e) {
                if (!is_cancelled_err(e, cancel)) console.warn(`[seabed] Trash delete failed: ${e.message}`);
            }
            next(!cancel?.is_cancelled());
        });
    }, () => !cancel?.is_cancelled() && on_done?.());
}

export function empty_trash_async(batch_size, on_done, cancel = null) {
    Gio.DBus.session.call(
        NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], 'EmptyTrash',
        new GLib.Variant('(ba{sv})', [false, {}]), null, Gio.DBusCallFlags.NONE, 15000, cancel, (conn, res) => {
            try {
                conn.call_finish(res);
                if (!cancel?.is_cancelled()) on_done?.();
                return;
            } catch (err) {
                if (is_cancelled_err(err, cancel)) return;
                console.warn(`[seabed] EmptyTrash D-Bus fallback to GIO: ${err.message}`);
            }
            empty_trash_via_gio(batch_size, on_done, cancel);
        });
}

function transfer_dir_recursive_async(src, dst, is_move, cb, cancel) {
    dst.make_directory_async(GLib.PRIORITY_DEFAULT, cancel, (df, mres) => {
        try {
            df.make_directory_finish(mres);
        } catch (err) {
            if (!is_cancelled_err(err, cancel)) console.warn(`[seabed] GIO mkdir failed: ${err.message}`);
            cb(false);
            return;
        }
        walk_dir_batches(src, 'standard::name,standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, 32,
            cancel, (cs, info, next) => {
                const cd = dst.get_child(info.get_name());
                if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                    transfer_dir_recursive_async(cs, cd, is_move, next, cancel);
                } else transfer_single_gio_async(cs, cd, !is_move, next, cancel);
            },
            (ok) => {
                if (cancel?.is_cancelled() || !is_move || !ok) {
                    cb(!cancel?.is_cancelled() && ok);
                    return;
                }
                src.delete_async(GLib.PRIORITY_DEFAULT, cancel, (rf, dres) => {
                    try {
                        rf.delete_finish(dres);
                    } catch (e) {
                        ok = false;
                        if (!is_cancelled_err(e, cancel)) console.warn(`[seabed] rmdir: ${e.message}`);
                    }
                    cb(!cancel?.is_cancelled() && ok);
                });
            });
    });
}

function transfer_single_gio_async(src, dst, is_copy, cb, cancel) {
    const flags = Gio.FileCopyFlags.NOFOLLOW_SYMLINKS;
    const on_finish = (op, finish_fn) => {
        try {
            finish_fn();
            cb(!cancel?.is_cancelled());
        } catch (err) {
            if (is_cancelled_err(err, cancel)) cb(false);
            else if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.WOULD_RECURSE)) {
                transfer_dir_recursive_async(src, dst, !is_copy, cb, cancel);
            } else {
                console.warn(`[seabed] GIO ${op} failed for ${src.get_uri()}: ${err.message}`);
                cb(false);
            }
        }
    };
    if (is_copy) {
        src.copy_async(dst, flags, GLib.PRIORITY_DEFAULT, cancel, null,
            (f, res) => on_finish('copy', () => f.copy_finish(res)));
        return;
    }
    src.move_async(dst, flags, GLib.PRIORITY_DEFAULT, cancel, null,
        (f, res) => on_finish('move', () => f.move_finish(res)));
}

export function fallback_gio_pairs_async(pairs, is_copy, on_done, cancel = null) {
    let pending = pairs.length;
    if (pending === 0) {
        if (!cancel?.is_cancelled()) on_done?.(true);
        return;
    }
    let all_ok = true;
    const done_one = (ok) => {
        all_ok = all_ok && Boolean(ok);
        if ((pending -= 1) === 0 && !cancel?.is_cancelled()) on_done?.(all_ok);
    };
    for (const [src, dst] of pairs) transfer_single_gio_async(src, dst, is_copy, done_one, cancel);
}

function dispatch_dbus_transfer(pairs, target_uri, is_copy, on_done, cancel) {
    const method = is_copy ? 'CopyURIs' : 'MoveURIs';
    Gio.DBus.session.call(
        NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], method,
        new GLib.Variant('(assa{sv})', [pairs.map(([s]) => s.get_uri()), target_uri, {}]),
        null, Gio.DBusCallFlags.NONE, 600000, cancel, (conn, res) => {
            try {
                conn.call_finish(res);
                if (!cancel?.is_cancelled()) on_done?.(true);
            } catch (err) {
                if (is_cancelled_err(err, cancel)) return;
                if (is_dbus_unavailable_error(err)) {
                    console.warn(`[seabed] D-Bus ${method} unavailable, falling back to GIO: ${err.message}`);
                    fallback_gio_pairs_async(pairs, is_copy, on_done, cancel);
                    return;
                }
                console.warn(`[seabed] D-Bus ${method} failed: ${err.message}`);
                on_done?.(false);
            }
        });
}

function transfer_uris_async(source_uris, target_uri, is_copy, on_done, cancel = null) {
    if (!Array.isArray(source_uris) || !target_uri || cancel?.is_cancelled()) return [];
    const [valid, pairs] = [[], []];
    const is_trash = target_uri === 'trash:///';
    let [trash_pending, trash_ok, dst_dir] = [0, true, null];
    try {
        if (!is_trash) dst_dir = Gio.File.new_for_uri(target_uri);
    } catch (err) {
        console.warn(`[seabed] Invalid target URI ${target_uri}: ${err.message}`);
        return [];
    }
    for (const u of source_uris) {
        if (!u || u === target_uri) continue;
        try {
            const src = Gio.File.new_for_uri(u);
            if (is_trash) {
                trash_pending += 1;
                src.trash_async(GLib.PRIORITY_DEFAULT, cancel, (f, tres) => {
                    let ok = false;
                    try {
                        ok = Boolean(f.trash_finish(tres));
                    } catch (err) {
                        if (!is_cancelled_err(err, cancel)) console.warn(`[seabed] Failed to trash ${u}: ${err.message}`);
                    }
                    trash_ok = trash_ok && ok;
                    if ((trash_pending -= 1) === 0 && !cancel?.is_cancelled()) on_done?.(trash_ok);
                });
                valid.push(u);
                continue;
            }
            const base = src.get_basename();
            if (!base) continue;
            const dst = dst_dir.get_child(base);
            if ((!is_copy && (src.equal(dst) || src.get_parent()?.equal(dst_dir))) || (is_copy && src.equal(dst))) continue;
            valid.push(u);
            pairs.push([src, dst]);
        } catch (err) {
            console.warn(`[seabed] Skipping invalid source URI ${u}: ${err.message}`);
        }
    }
    if (pairs.length > 0) dispatch_dbus_transfer(pairs, target_uri, is_copy, on_done, cancel);
    return valid;
}

export function move_uris_to_target(source_uris, target_uri, on_done, is_copy = false, cancel = null) {
    return transfer_uris_async(source_uris, target_uri, Boolean(is_copy), on_done, cancel);
}

export function move_uri_to_target(source_uri, target_uri, on_done, is_copy = false, cancel = null) {
    return transfer_uris_async([source_uri], target_uri, Boolean(is_copy), on_done, cancel).length > 0;
}

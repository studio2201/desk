// SPDX-License-Identifier: GPL-3.0-or-later
// Pure asynchronous GIO and FileOperations2 D-Bus file mutation operations.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const NAUTILUS_DBUS = Object.freeze([
    'org.gnome.Nautilus', '/org/gnome/Nautilus/FileOperations2', 'org.gnome.Nautilus.FileOperations2',
]);

export function create_new_folder_async(desk_path, on_done) {
    const desk_dir = Gio.File.new_for_path(desk_path);
    const try_idx = (idx) => {
        if (idx > 64) {
            return;
        }
        const candidate = desk_dir.get_child(idx === 1 ? 'New Folder' : `New Folder (${idx})`);
        candidate.make_directory_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
            try {
                if (f.make_directory_finish(res)) {
                    on_done?.();
                }
            } catch (err) {
                if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) {
                    try_idx(idx + 1);
                } else {
                    console.warn(`[seabed] Failed to create folder ${candidate.get_path()}: ${err.message}`);
                }
            }
        });
    };
    try_idx(1);
}

function empty_trash_via_gio(batch_size, on_done) {
    const trash = Gio.File.new_for_uri('trash:///');
    trash.enumerate_children_async(
        'standard::name', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null,
        (src, eres) => {
            let enumerator;
            try {
                enumerator = src.enumerate_children_finish(eres);
            } catch (err) {
                console.warn(`[seabed] Failed to enumerate trash:///: ${err.message}`);
                on_done?.();
                return;
            }
            const step = () => {
                enumerator.next_files_async(batch_size, GLib.PRIORITY_DEFAULT, null, (esrc, nres) => {
                    let infos = [];
                    try {
                        infos = esrc.next_files_finish(nres);
                    } catch (err) {
                        console.warn(`[seabed] Failed to read trash batch: ${err.message}`);
                        infos = [];
                    }
                    if (!infos || infos.length === 0) {
                        try {
                            esrc.close_async(GLib.PRIORITY_DEFAULT, null, null);
                        } catch (err) {
                            console.warn(`[seabed] Failed to close trash enumerator: ${err.message}`);
                        }
                        on_done?.();
                        return;
                    }
                    let pending = infos.length;
                    for (const info of infos) {
                        trash.get_child(info.get_name()).delete_async(GLib.PRIORITY_DEFAULT, null, (df, dres) => {
                            try {
                                df.delete_finish(dres);
                            } catch (err) {
                                console.warn(`[seabed] Failed to delete trash item: ${err.message}`);
                            }
                            if ((pending -= 1) === 0) {
                                step();
                            }
                        });
                    }
                });
            };
            step();
        },
    );
}

export function empty_trash_async(batch_size, on_done) {
    Gio.DBus.session.call(
        NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], 'EmptyTrash',
        new GLib.Variant('(ba{sv})', [false, {}]), null, Gio.DBusCallFlags.NONE, 15000, null,
        (conn, res) => {
            try {
                conn.call_finish(res);
                on_done?.();
                return;
            } catch (err) {
                console.warn(`[seabed] EmptyTrash D-Bus fallback to GIO: ${err.message}`);
            }
            empty_trash_via_gio(batch_size, on_done);
        },
    );
}

function fallback_gio_pairs_async(pairs, is_copy, on_done) {
    let pending = pairs.length;
    if (pending === 0) {
        on_done?.();
        return;
    }
    const done_one = () => {
        if ((pending -= 1) === 0) {
            on_done?.();
        }
    };
    for (const [src, dst] of pairs) {
        if (is_copy) {
            src.copy_async(dst, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
                try {
                    f.copy_finish(res);
                } catch (err) {
                    console.warn(`[seabed] GIO copy failed for ${src.get_uri()}: ${err.message}`);
                }
                done_one();
            });
        } else {
            src.move_async(dst, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
                try {
                    f.move_finish(res);
                } catch (err) {
                    console.warn(`[seabed] GIO move failed for ${src.get_uri()}: ${err.message}`);
                }
                done_one();
            });
        }
    }
}

function dispatch_dbus_transfer(pairs, target_uri, is_copy, on_done) {
    const method = is_copy ? 'CopyURIs' : 'MoveURIs';
    Gio.DBus.session.call(
        NAUTILUS_DBUS[0], NAUTILUS_DBUS[1], NAUTILUS_DBUS[2], method,
        new GLib.Variant('(assa{sv})', [pairs.map(([s]) => s.get_uri()), target_uri, {}]),
        null, Gio.DBusCallFlags.NONE, 5000, null,
        (conn, res) => {
            try {
                conn.call_finish(res);
                on_done?.();
            } catch (err) {
                console.warn(`[seabed] D-Bus ${method} failed, falling back to GIO: ${err.message}`);
                fallback_gio_pairs_async(pairs, is_copy, on_done);
            }
        },
    );
}

function transfer_uris_async(source_uris, target_uri, is_copy, on_done) {
    if (!Array.isArray(source_uris) || !target_uri) {
        return [];
    }
    const valid = [];
    const pairs = [];
    const is_trash = target_uri === 'trash:///';
    let dst_dir = null;
    try {
        if (!is_trash) {
            dst_dir = Gio.File.new_for_uri(target_uri);
        }
    } catch (err) {
        console.warn(`[seabed] Invalid target URI ${target_uri}: ${err.message}`);
        return [];
    }
    for (const u of source_uris) {
        if (!u || u === target_uri) {
            continue;
        }
        try {
            const src = Gio.File.new_for_uri(u);
            if (is_trash) {
                src.trash_async(GLib.PRIORITY_DEFAULT, null, (f, tres) => {
                    try {
                        f.trash_finish(tres);
                    } catch (err) {
                        console.warn(`[seabed] Failed to trash ${u}: ${err.message}`);
                    }
                    on_done?.();
                });
                valid.push(u);
                continue;
            }
            const base = src.get_basename();
            if (!base) {
                continue;
            }
            const dst = dst_dir.get_child(base);
            if ((!is_copy && (src.equal(dst) || src.get_parent()?.equal(dst_dir))) || (is_copy && src.equal(dst))) {
                continue;
            }
            valid.push(u);
            pairs.push([src, dst]);
        } catch (err) {
            console.warn(`[seabed] Skipping invalid source URI ${u}: ${err.message}`);
        }
    }
    if (pairs.length > 0) {
        dispatch_dbus_transfer(pairs, target_uri, is_copy, on_done);
    }
    return valid;
}

export function move_uris_to_target(source_uris, target_uri, on_done, is_copy = false) {
    return transfer_uris_async(source_uris, target_uri, Boolean(is_copy), on_done);
}

export function move_uri_to_target(source_uri, target_uri, on_done, is_copy = false) {
    return transfer_uris_async([source_uri], target_uri, Boolean(is_copy), on_done).length > 0;
}

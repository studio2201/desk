// SPDX-License-Identifier: GPL-3.0-or-later
// Native GNOME Shell ModalDialog prompts for rename, permanent delete confirmation, and file properties.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import { validate_rename } from '../../../core/desktop/clipboard_rules.js';

const _active_dialogs = new Set();

export function close_all_dialogs() {
    for (const dlg of Array.from(_active_dialogs)) {
        try {
            dlg.close();
        } catch (_e) {
            /* dialog already closed */
        }
    }
    _active_dialogs.clear();
}

function watch_actor_destroyed(actor) {
    let destroyed = false;
    actor?.connect('destroy', () => {
        destroyed = true;
    });
    return () => destroyed;
}

function create_tracked_dialog(cancel) {
    const dlg = new ModalDialog.ModalDialog({ styleClass: 'seabed-modal-dialog', destroyOnClose: true });
    const dlg_cancel = new Gio.Cancellable();
    let closed = false;
    _active_dialogs.add(dlg);
    const sig = dlg.connect('closed', () => {
        closed = true;
        dlg_cancel.cancel();
        _active_dialogs.delete(dlg);
        dlg.disconnect(sig);
    });
    return { dlg, dlg_cancel, is_dead: () => closed || dlg_cancel.is_cancelled() || Boolean(cancel?.is_cancelled()) };
}

function make_dialog_vbox(min_w, spacing, title) {
    const style = `min-width: ${min_w}px; spacing: ${spacing}px;`;
    const box = new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, style });
    box.add_child(new St.Label({ text: title, style: 'font-weight: 700; font-size: 1.15em; margin-bottom: 8px;' }));
    return box;
}

function add_prop_row(box, key, value) {
    const row = new St.BoxLayout({ style: 'spacing: 12px; margin-bottom: 4px;' });
    const k_lbl = new St.Label({ text: key, style: 'font-weight: 600; min-width: 96px; opacity: 190;' });
    const v_lbl = new St.Label({ text: value, x_expand: true });
    const ct = v_lbl.clutter_text;
    if (ct) {
        ct.set_ellipsize(Pango.EllipsizeMode.NONE);
        ct.set_line_wrap(true);
        ct.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
    }
    row.add_child(k_lbl);
    row.add_child(v_lbl);
    box.add_child(row);
    return v_lbl;
}

function format_unix_mode(mode) {
    const perms = mode & 0o777;
    const rwx = Array.from({ length: 9 }, (_, i) => ((perms & (1 << (8 - i))) ? 'rwx'[i % 3] : '-')).join('');
    return `0${perms.toString(8).padStart(3, '0')} (${rwx})`;
}

function compute_folder_stats(dir, dlg_cancel, is_dead, on_progress) {
    const stats = { count: 0, bytes: 0 };
    const queue = [dir];
    const next_dir = () => {
        if (is_dead() || queue.length === 0 || stats.count >= 16384) {
            if (!is_dead()) on_progress(stats.count, stats.bytes, true);
            return;
        }
        const cur = queue.shift();
        cur.enumerate_children_async(
            'standard::name,standard::type,standard::size',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, dlg_cancel, (s, er) => {
                if (is_dead()) return undefined;
                let en;
                try {
                    en = s.enumerate_children_finish(er);
                } catch (_e) {
                    return next_dir();
                }
                const step = () => {
                    en.next_files_async(64, GLib.PRIORITY_DEFAULT, dlg_cancel, (es, nr) => {
                        let list = [];
                        try {
                            list = es.next_files_finish(nr) || [];
                        } catch (_e) {
                            list = [];
                        }
                        if (is_dead() || list.length === 0 || stats.count >= 16384) {
                            es.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            if (!is_dead()) on_progress(stats.count, stats.bytes, false);
                            next_dir();
                            return;
                        }
                        for (const info of list) {
                            stats.count += 1;
                            if (info.get_file_type() === Gio.FileType.DIRECTORY) queue.push(cur.get_child(info.get_name()));
                            else stats.bytes += Number(info.get_size()) || 0;
                        }
                        step();
                    });
                };
                step();
                return undefined;
            });
        return undefined;
    };
    next_dir();
}

function submit_rename_async(entry, trimmed, ctx) {
    const finish = (new_id, new_file) => {
        const sig = ctx.dlg.connect('closed', () => {
            ctx.dlg.disconnect(sig);
            if (!ctx.cancel?.is_cancelled()) ctx.on_renamed?.(entry.id, new_id, new_file);
        });
        ctx.dlg.close();
    };
    const cur_name = entry.path ? GLib.path_get_basename(entry.path) : entry.name;
    if (trimmed === cur_name) return finish(entry.id, null);
    if (ctx.ok_btn) ctx.ok_btn.reactive = false;
    Gio.File.new_for_uri(entry.uri).set_display_name_async(trimmed, GLib.PRIORITY_DEFAULT, ctx.dlg_cancel, (f, res) => {
        if (ctx.is_dead()) return;
        try {
            const new_file = f.set_display_name_finish(res);
            finish(`file:${new_file.get_uri()}`, new_file);
        } catch (e) {
            if (!ctx.is_err_dead()) {
                ctx.err_lbl.text = e.message;
                ctx.err_lbl.visible = true;
            }
            if (ctx.ok_btn && !ctx.is_ok_dead()) ctx.ok_btn.reactive = true;
        }
    });
    return undefined;
}

export function open_rename_dialog(entry, existing_names, cancel, on_renamed) {
    if (!entry || entry.is_special || !entry.uri) return null;
    const { dlg, dlg_cancel, is_dead } = create_tracked_dialog(cancel);
    const taken = existing_names instanceof Set ? existing_names : new Set(existing_names || []);
    const box = make_dialog_vbox(340, 8, 'Rename');
    const cur_name = entry.path ? GLib.path_get_basename(entry.path) : entry.name;
    const name_entry = new St.Entry({ text: cur_name, can_focus: true, x_expand: true });
    const err_lbl = new St.Label({ text: '', style: 'color: #e01b24; font-size: 0.9em;', visible: false });
    const is_err_dead = watch_actor_destroyed(err_lbl);
    box.add_child(name_entry);
    box.add_child(err_lbl);
    dlg.contentLayout.add_child(box);
    let [ok_btn, is_ok_dead] = [null, () => true];
    const validate = () => {
        const raw = name_entry.get_text();
        const trimmed = raw.trim();
        let err = '';
        if (!validate_rename(raw)) err = 'Name cannot be empty, ".", "..", or contain "/".';
        else if (trimmed !== cur_name && taken.has(trimmed)) err = 'An item with this name already exists.';
        err_lbl.text = err;
        err_lbl.visible = err.length > 0;
        const ok = err.length === 0;
        if (ok_btn) Object.assign(ok_btn, { reactive: ok, can_focus: ok, opacity: ok ? 255 : 110 });
        return ok;
    };
    const submit = () => {
        if (!validate()) return;
        submit_rename_async(entry, name_entry.get_text().trim(),
            { dlg, dlg_cancel, cancel, is_dead, err_lbl, ok_btn, is_err_dead, is_ok_dead, on_renamed });
    };
    dlg.addButton({ label: 'Cancel', action: () => dlg.close(), key: Clutter.KEY_Escape });
    ok_btn = dlg.addButton({ label: 'Rename', action: submit, default: true });
    is_ok_dead = watch_actor_destroyed(ok_btn);
    name_entry.clutter_text.connect('text-changed', validate);
    name_entry.clutter_text.connect('activate', submit);
    dlg.connect('opened', () => {
        name_entry.grab_key_focus();
        const dot = entry.kind !== 'folder' ? entry.name.lastIndexOf('.') : -1;
        name_entry.clutter_text.set_selection(0, dot > 0 && dot < entry.name.length - 1 ? dot : -1);
    });
    dlg.setInitialKeyFocus(name_entry);
    validate();
    dlg.open();
    return dlg;
}

export function open_confirm_delete_dialog(entries, on_confirm) {
    const targets = (entries || []).filter((e) => e && !e.is_special && e.uri?.startsWith('file://'));
    if (targets.length === 0) return null;
    const { dlg } = create_tracked_dialog(null);
    const title = targets.length === 1
        ? `Delete "${targets[0].name}" permanently?` : `Delete ${targets.length} items permanently?`;
    const box = make_dialog_vbox(340, 8, title);
    box.add_child(new St.Label({ text: 'This action cannot be undone. Selected items will be permanently deleted.',
        style: 'opacity: 210;' }));
    dlg.contentLayout.add_child(box);
    dlg.addButton({ label: 'Cancel', action: () => dlg.close(), key: Clutter.KEY_Escape });
    const del_btn = dlg.addButton({ label: 'Delete Permanently', action: () => {
        dlg.close();
        on_confirm?.(targets);
    } });
    del_btn.add_style_class_name('destructive-action');
    dlg.open();
    return dlg;
}

export function open_properties_dialog(entry, cancel) {
    if (!entry) return null;
    const { dlg, dlg_cancel, is_dead } = create_tracked_dialog(cancel);
    const box = make_dialog_vbox(380, 4, 'Properties');
    const kind_map = { folder: 'Folder', home: 'Home Folder', trash: 'Trash', volume: 'Volume' };
    const kind_txt = kind_map[entry.kind] || entry.kind || 'File';
    const is_dir = entry.kind === 'folder' || entry.kind === 'home';
    const sz_txt = is_dir ? 'Calculating…' : `${GLib.format_size(entry.size || 0)} (${entry.size || 0} bytes)`;
    const mod_txt = entry.mtime > 0
        ? GLib.DateTime.new_from_unix_local(entry.mtime).format('%Y-%m-%d %H:%M:%S') : '—';
    add_prop_row(box, 'Name', entry.name || '—');
    add_prop_row(box, 'Kind', kind_txt);
    const sz_lbl = add_prop_row(box, 'Size', sz_txt);
    const is_sz_dead = watch_actor_destroyed(sz_lbl);
    add_prop_row(box, 'Location', entry.path || entry.uri || '—');
    add_prop_row(box, 'Modified', mod_txt);
    const perm_lbl = add_prop_row(box, 'Permissions', '—');
    const is_perm_dead = watch_actor_destroyed(perm_lbl);
    dlg.contentLayout.add_child(box);
    dlg.addButton({ label: 'Close', action: () => dlg.close(), key: Clutter.KEY_Escape, default: true });

    if (is_dir && entry.uri) {
        compute_folder_stats(Gio.File.new_for_uri(entry.uri), dlg_cancel, is_dead, (cnt, bytes) => {
            if (!is_dead() && !is_sz_dead()) sz_lbl.text = `${cnt} items, ${GLib.format_size(bytes)}`;
        });
    }
    if (entry.uri && !entry.is_special) {
        Gio.File.new_for_uri(entry.uri).query_info_async(
            'unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, dlg_cancel, (f, res) => {
                if (is_dead() || is_perm_dead()) return;
                try {
                    const mode = f.query_info_finish(res).get_attribute_uint32('unix::mode');
                    perm_lbl.text = format_unix_mode(mode);
                } catch (_e) { perm_lbl.text = '—'; }
            });
    }
    dlg.open();
    return dlg;
}

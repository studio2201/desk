// SPDX-License-Identifier: GPL-3.0-or-later
// Async ~/Desktop enumerator, Home & trash:/// inspector, and Gio.VolumeMonitor mount watcher.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { is_home_desktop_dir } from '../../../core/desktop/entry_rules.js';
import {
    build_file_entry, build_home_entry, build_trash_entry, build_volume_entry,
    clear_entry_caches, is_network_mount, resolve_desktop_dir_path,
} from './desktop_entries.js';

const MAX_DESKTOP_ENTRIES = 256;
export const MAX_TRASH_PROBES = 64;
const MAX_VOLUMES = 32;
export const DESK_MONITOR_EVENTS = Object.freeze(new Set([
    Gio.FileMonitorEvent.CREATED, Gio.FileMonitorEvent.DELETED, Gio.FileMonitorEvent.CHANGES_DONE_HINT,
    Gio.FileMonitorEvent.MOVED_IN, Gio.FileMonitorEvent.MOVED_OUT, Gio.FileMonitorEvent.RENAMED,
    Gio.FileMonitorEvent.MOVED, Gio.FileMonitorEvent.ATTRIBUTE_CHANGED,
]));
const QUERY_ATTRS = 'standard::name,standard::display-name,standard::type,standard::icon,standard::content-type,' +
    'standard::size,standard::is-hidden,standard::is-symlink,time::modified,thumbnail::path,unix::mode,metadata::trusted';

function is_ignorable_io_error(err) {
    return Boolean(err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ||
        err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND));
}

function warn_io(cancel, label, err) {
    if (!cancel?.is_cancelled() && !is_ignorable_io_error(err)) console.warn(`[desk] ${label}: ${err.message}`);
}

function finish_io(cancel, label, fn, fallback) {
    try {
        return fn();
    } catch (err) {
        warn_io(cancel, label, err);
        return fallback;
    }
}

function close_enumerator(esrc) {
    try {
        esrc.close_async(GLib.PRIORITY_DEFAULT, null, null);
    } catch (err) {
        console.warn(`[desk] Failed closing enumerator: ${err.message}`);
    }
}

export class DesktopFileScanner {
    constructor(settings, on_entries_changed, on_thumb_ready = null, on_trash_changed = null) {
        Object.assign(this, {
            settings, on_entries_changed, on_thumb_ready, on_trash_changed, cancellable: null,
            thumb_cancellable: null, trash_cancellable: null, desktop_monitor: null, trash_monitor: null,
            desktop_sig: 0, trash_sig: 0, debounce_id: 0, trash_debounce_id: 0,
            vol_monitor: Gio.VolumeMonitor.get(), vol_sigs: [],
        });
        this._setup_monitors();
    }

    _setup_monitors() {
        const desk_path = resolve_desktop_dir_path();
        if (!is_home_desktop_dir(desk_path, GLib.get_home_dir())) {
            try {
                this.desktop_monitor = Gio.File.new_for_path(desk_path).monitor_directory(
                    Gio.FileMonitorFlags.WATCH_MOVES, null);
                this.desktop_sig = this.desktop_monitor.connect('changed', (_m, _f, _o, ev_type) => {
                    if (DESK_MONITOR_EVENTS.has(ev_type)) this.schedule_rescan();
                });
            } catch (err) {
                this.desktop_monitor = null;
                warn_io(null, `Watch ${desk_path} failed`, err);
            }
        }
        try {
            this.trash_monitor = Gio.File.new_for_uri('trash:///').monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this.trash_sig = this.trash_monitor.connect('changed', () => {
                if (this.settings.show_trash()) this._schedule_trash_probe();
            });
        } catch (err) {
            this.trash_monitor = null;
            warn_io(null, 'Watch trash:/// failed', err);
        }
        if (this.vol_monitor) {
            for (const sig of ['mount-added', 'mount-removed', 'mount-changed']) {
                this.vol_sigs.push(this.vol_monitor.connect(sig, (_vm, mount) => {
                    const net = is_network_mount(mount);
                    if (this.settings.show_volumes() && (!net || this.settings.show_network_volumes())) {
                        this.schedule_rescan();
                    }
                }));
            }
        }
    }

    _schedule_trash_probe() {
        if (!this.on_trash_changed) {
            this.schedule_rescan();
            return;
        }
        if (this.trash_debounce_id !== 0) GLib.Source.remove(this.trash_debounce_id);
        this.trash_debounce_id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this.trash_debounce_id = 0;
            this.trash_cancellable?.cancel();
            const cancel = new Gio.Cancellable();
            this.trash_cancellable = cancel;
            this._probe_trash_non_empty(cancel).then((has_trash) => {
                if (!cancel.is_cancelled()) this.on_trash_changed(has_trash);
            });
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this.trash_debounce_id, '[desk] trash-probe-debounce');
    }

    schedule_rescan(delay_ms = 120) {
        if (this.debounce_id !== 0) GLib.Source.remove(this.debounce_id);
        this.debounce_id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay_ms, () => {
            this.debounce_id = 0;
            this.scan_now();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this.debounce_id, '[desk] rescan-debounce');
    }

    scan_now() {
        if (this.debounce_id !== 0) { GLib.Source.remove(this.debounce_id); this.debounce_id = 0; }
        this.cancellable?.cancel();
        if (this.thumb_cancellable === null) this.thumb_cancellable = new Gio.Cancellable();
        const cancel = new Gio.Cancellable();
        this.cancellable = cancel;
        this._run_scan(cancel, this.thumb_cancellable).catch((err) => warn_io(cancel, 'Desktop scan failed', err));
    }

    async _run_scan(cancel, thumb_cancel) {
        const entries = [];
        if (this.settings.show_home()) entries.push(build_home_entry());
        const want_trash = this.settings.show_trash();
        const [has_trash, desk_entries] = await Promise.all([
            want_trash ? this._probe_trash_non_empty(cancel) : Promise.resolve(false),
            this._enumerate_desktop_dir(cancel, thumb_cancel),
        ]);
        if (cancel.is_cancelled()) return;
        if (want_trash) entries.push(build_trash_entry(has_trash));
        if (this.settings.show_volumes()) {
            const mounts = this.vol_monitor ? this.vol_monitor.get_mounts() : [];
            let count = 0;
            for (const mount of mounts) {
                if (count >= MAX_VOLUMES) break;
                if (mount.is_shadowed()) continue;
                const net = is_network_mount(mount);
                if (net && !this.settings.show_network_volumes()) continue;
                const vol_entry = build_volume_entry(mount);
                if (!vol_entry) continue;
                entries.push(vol_entry);
                count += 1;
            }
        }
        entries.push(...desk_entries);
        if (this.cancellable === cancel) this.cancellable = null;
        this.on_entries_changed(entries);
    }

    _probe_trash_non_empty(cancel) {
        return new Promise((resolve) => {
            Gio.File.new_for_uri('trash:///').enumerate_children_async(
                'standard::name', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancel, (src, res) => {
                    const enumerator = finish_io(
                        cancel, 'Trash enumerate failed', () => src.enumerate_children_finish(res), null);
                    if (!enumerator) {
                        resolve(false);
                        return;
                    }
                    enumerator.next_files_async(1, GLib.PRIORITY_DEFAULT, cancel, (esrc, eres) => {
                        const list = finish_io(cancel, 'Trash probe failed', () => esrc.next_files_finish(eres), []);
                        close_enumerator(esrc);
                        resolve(Array.isArray(list) && list.length > 0);
                    });
                });
        });
    }

    _read_desktop_batch(enumerator, desk_file, desk_path, out, cancel, thumb_cancel, resolve) {
        const show_hidden = this.settings.show_hidden_files();
        const step = () => {
            enumerator.next_files_async(32, GLib.PRIORITY_DEFAULT, cancel, (esrc, eres) => {
                const infos = finish_io(cancel, `Failed reading ${desk_path}`, () => esrc.next_files_finish(eres), []);
                if (cancel.is_cancelled() || !infos || infos.length === 0 || out.length >= MAX_DESKTOP_ENTRIES) {
                    close_enumerator(esrc);
                    resolve(out);
                    return;
                }
                for (const info of infos) {
                    if (out.length >= MAX_DESKTOP_ENTRIES) break;
                    const raw_name = info.get_name() || '';
                    if (!show_hidden && (info.get_is_hidden() || raw_name.startsWith('.'))) continue;
                    out.push(build_file_entry(
                        desk_file.get_child(raw_name), info, raw_name, thumb_cancel, this.on_thumb_ready));
                }
                if (out.length >= MAX_DESKTOP_ENTRIES) {
                    close_enumerator(esrc);
                    resolve(out);
                    return;
                }
                step();
            });
        };
        step();
    }

    _enumerate_desktop_dir(cancel, thumb_cancel) {
        const desk_path = resolve_desktop_dir_path();
        if (is_home_desktop_dir(desk_path, GLib.get_home_dir())) return Promise.resolve([]);
        return new Promise((resolve) => {
            const desk_file = Gio.File.new_for_path(desk_path);
            desk_file.enumerate_children_async(
                QUERY_ATTRS, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancel, (src, res) => {
                    const enumerator = finish_io(
                        cancel, `Failed to enumerate ${desk_path}`, () => src.enumerate_children_finish(res), null);
                    if (!enumerator) {
                        resolve([]);
                        return;
                    }
                    this._read_desktop_batch(enumerator, desk_file, desk_path, [], cancel, thumb_cancel, resolve);
                });
        });
    }

    destroy() {
        for (const id_key of ['debounce_id', 'trash_debounce_id']) {
            if (this[id_key] !== 0) {
                GLib.Source.remove(this[id_key]);
                this[id_key] = 0;
            }
        }
        for (const c_key of ['cancellable', 'thumb_cancellable', 'trash_cancellable']) {
            if (this[c_key] !== null) {
                this[c_key].cancel();
                this[c_key] = null;
            }
        }
        clear_entry_caches();
        for (const [m_key, s_key] of [['desktop_monitor', 'desktop_sig'], ['trash_monitor', 'trash_sig']]) {
            const mon = this[m_key];
            if (!mon) continue;
            if (this[s_key] !== 0) mon.disconnect(this[s_key]);
            mon.cancel();
            Object.assign(this, { [m_key]: null, [s_key]: 0 });
        }
        if (this.vol_monitor !== null) {
            for (const id of this.vol_sigs) this.vol_monitor.disconnect(id);
            this.vol_sigs.length = 0;
            this.vol_monitor = null;
        }
    }
}

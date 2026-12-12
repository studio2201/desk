// SPDX-License-Identifier: GPL-3.0-or-later
// GI-only leaf for launching desktop entries, URIs, Settings panels, and terminal windows.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';

const TERMINAL_DBUS_APPS = Object.freeze({
    'org.gnome.Ptyxis.desktop': ['org.gnome.Ptyxis', '/org/gnome/Ptyxis', 'ptyxis'],
    'org.gnome.Console.desktop': ['org.gnome.Console', '/org/gnome/Console', 'kgx'],
});
const TERMINAL_DESKTOP_IDS = Object.freeze([
    'org.gnome.Ptyxis.desktop', 'org.gnome.Console.desktop', 'org.gnome.Terminal.desktop',
    'kitty.desktop', 'com.mitchellh.ghostty.desktop', 'Alacritty.desktop', 'foot.desktop',
]);

function make_launch_ctx() {
    try {
        return global.create_app_launch_context?.(0, -1) || null;
    } catch (err) {
        console.warn(`[seabed] Failed to create app launch context: ${err.message}`);
        return null;
    }
}

export function open_uri_with_ctx(uri) {
    if (!uri) {
        return;
    }
    const ctx = make_launch_ctx();
    try {
        Gio.AppInfo.launch_default_for_uri_async(uri, ctx, null, (_src, res) => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(res);
            } catch (err) {
                console.warn(`[seabed] Failed to open URI ${uri}: ${err.message}`);
            }
        });
    } catch (err) {
        console.warn(`[seabed] Async URI launch failed for ${uri}, retrying sync: ${err.message}`);
        try {
            Gio.AppInfo.launch_default_for_uri(uri, ctx);
        } catch (sync_err) {
            console.warn(`[seabed] Failed to open URI ${uri}: ${sync_err.message}`);
        }
    }
}

export function launch_desktop_entry(entry) {
    if (!entry) {
        return;
    }
    if (entry.is_desktop_launcher) {
        if (!entry.path || !entry.trusted) {
            return;
        }
        try {
            GioUnix.DesktopAppInfo.new_from_filename(entry.path)?.launch([], make_launch_ctx());
        } catch (err) {
            console.warn(`[seabed] Failed to launch desktop entry ${entry.path}: ${err.message}`);
        }
        return;
    }
    open_uri_with_ctx(entry.uri);
}

export function set_desktop_file_trusted(path, on_done) {
    if (!path) {
        return;
    }
    const file = Gio.File.new_for_path(path);
    file.query_info_async('unix::mode', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (f, res) => {
        let mode = 0o744;
        try {
            mode = f.query_info_finish(res).get_attribute_uint32('unix::mode') | 0o100;
        } catch (err) {
            console.warn(`[seabed] Failed to query mode for ${path}, defaulting to 0744: ${err.message}`);
        }
        const info = new Gio.FileInfo();
        info.set_attribute_string('metadata::trusted', 'true');
        info.set_attribute_uint32('unix::mode', mode);
        f.set_attributes_async(info, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (_f2, sres) => {
            try {
                f.set_attributes_finish(sres);
            } catch (err) {
                console.warn(`[seabed] Failed to mark ${path} as trusted: ${err.message}`);
            }
            on_done?.();
        });
    });
}

export function launch_settings_panel(panel_id) {
    const args = new GLib.Variant('(sava{sv})', ['launch-panel', [new GLib.Variant('(sav)', [panel_id, []])], {}]);
    Gio.DBus.session.call(
        'org.gnome.Settings', '/org/gnome/Settings', 'org.gtk.Actions', 'Activate',
        args, null, Gio.DBusCallFlags.NONE, 3000, null,
        (conn, res) => {
            try {
                conn.call_finish(res);
            } catch (err) {
                console.warn(`[seabed] Settings D-Bus launch failed for ${panel_id}: ${err.message}`);
                try {
                    GioUnix.DesktopAppInfo.new('org.gnome.Settings.desktop')?.launch([], make_launch_ctx());
                } catch (fallback_err) {
                    console.warn(`[seabed] Failed to launch GNOME Settings fallback: ${fallback_err.message}`);
                }
            }
        },
    );
}

export function open_dir_in_terminal(dir_path) {
    if (!dir_path) {
        return;
    }
    const try_next = (idx) => {
        if (idx >= TERMINAL_DESKTOP_IDS.length) {
            open_uri_with_ctx(Gio.File.new_for_path(dir_path).get_uri());
            return;
        }
        const id = TERMINAL_DESKTOP_IDS[idx];
        let app = null;
        try {
            app = GioUnix.DesktopAppInfo.new(id);
        } catch (err) {
            console.warn(`[seabed] Failed to inspect terminal ${id}: ${err.message}`);
            app = null;
        }
        if (!app) {
            try_next(idx + 1);
            return;
        }
        const dbus_spec = TERMINAL_DBUS_APPS[id];
        if (dbus_spec) {
            const [bus, obj, bin] = dbus_spec;
            const args = new GLib.Variant('(oaaya{sv})', [
                '/', [bin, `--working-directory=${dir_path}`],
                { cwd: GLib.Variant.new_bytestring(dir_path) },
            ]);
            Gio.DBus.session.call(
                bus, obj, 'org.gtk.Application', 'CommandLine', args,
                null, Gio.DBusCallFlags.NONE, 3000, null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                    } catch (err) {
                        console.warn(`[seabed] Terminal D-Bus launch failed for ${id}: ${err.message}`);
                        try_next(idx + 1);
                    }
                },
            );
            return;
        }
        try {
            if (app.launch([Gio.File.new_for_path(dir_path)], make_launch_ctx())) {
                return;
            }
        } catch (err) {
            console.warn(`[seabed] Terminal launch failed for ${id}: ${err.message}`);
        }
        try_next(idx + 1);
    };
    try_next(0);
}

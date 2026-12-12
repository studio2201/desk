// SPDX-License-Identifier: GPL-3.0-or-later
// GI-only leaf for launching desktop entries, URIs, Settings panels, and terminal windows.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import { is_dbus_unavailable_error } from './file_actions.js';

const TERMINAL_DBUS_APPS = Object.freeze({
    'org.gnome.Ptyxis.desktop': ['org.gnome.Ptyxis', '/org/gnome/Ptyxis', 'ptyxis'],
    'org.gnome.Console.desktop': ['org.gnome.Console', '/org/gnome/Console', 'kgx'],
});
const TERMINAL_CLI_SPECS = Object.freeze({
    'org.gnome.Terminal.desktop': ['gnome-terminal', '--working-directory'],
    'kitty.desktop': ['kitty', '--directory'],
    'com.mitchellh.ghostty.desktop': ['ghostty', '--working-directory'],
    'Alacritty.desktop': ['alacritty', '--working-directory'],
    'foot.desktop': ['foot', '--working-directory'],
});
const TERMINAL_DESKTOP_IDS = Object.freeze([
    'org.gnome.Ptyxis.desktop', 'org.gnome.Console.desktop', 'org.gnome.Terminal.desktop',
    'kitty.desktop', 'com.mitchellh.ghostty.desktop', 'Alacritty.desktop', 'foot.desktop',
]);

const _terminal_cache = new Map();
let _settings_app;

export function clear_launch_cache() {
    _terminal_cache.clear();
    _settings_app = undefined;
}

export function build_platform_data(ctx, app, extra = null) {
    const data = extra ? { ...extra } : {};
    const token = app && ctx ? ctx.get_startup_notify_id(app, []) : '';
    if (token) {
        data['activation-token'] = GLib.Variant.new_string(token);
        data['desktop-startup-id'] = GLib.Variant.new_string(token);
    }
    return data;
}

function make_launch_ctx() {
    try {
        return global.create_app_launch_context(0, -1);
    } catch (err) {
        console.warn(`[seabed] Failed to create app launch context: ${err.message}`);
        return null;
    }
}

export function open_uri_with_ctx(uri) {
    if (!uri) return;
    const ctx = make_launch_ctx();
    Gio.AppInfo.launch_default_for_uri_async(uri, ctx, null, (_src, res) => {
        try {
            Gio.AppInfo.launch_default_for_uri_finish(res);
        } catch (err) {
            console.warn(`[seabed] Failed to open URI ${uri}: ${err.message}`);
        }
    });
}

export function launch_desktop_entry(entry) {
    if (!entry) return;
    if (entry.is_desktop_launcher) {
        if (!entry.path || !entry.trusted) return;
        if (entry.link_url) {
            open_uri_with_ctx(entry.link_url);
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

export function set_desktop_file_trusted(path, on_done, cancel = null) {
    if (!path || cancel?.is_cancelled()) return;
    const file = Gio.File.new_for_path(path);
    file.query_info_async('unix::mode', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancel, (f, res) => {
        let mode = 0o744;
        try {
            mode = f.query_info_finish(res).get_attribute_uint32('unix::mode') | 0o100;
        } catch (err) {
            if (cancel?.is_cancelled() || err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
            console.warn(`[seabed] Failed to query mode for ${path}, defaulting to 0744: ${err.message}`);
        }
        const info = new Gio.FileInfo();
        info.set_attribute_string('metadata::trusted', 'true');
        info.set_attribute_uint32('unix::mode', mode);
        f.set_attributes_async(info, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancel, (_f2, sres) => {
            try {
                f.set_attributes_finish(sres);
            } catch (err) {
                if (cancel?.is_cancelled() || err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                console.warn(`[seabed] Failed to mark ${path} as trusted: ${err.message}`);
            }
            if (!cancel?.is_cancelled()) on_done?.();
        });
    });
}

function resolve_settings_app() {
    if (_settings_app === undefined) {
        try {
            _settings_app = GioUnix.DesktopAppInfo.new('org.gnome.Settings.desktop');
        } catch (_e) {
            _settings_app = null;
        }
    }
    return _settings_app;
}

export function launch_settings_panel(panel_id) {
    const ctx = make_launch_ctx();
    const app = resolve_settings_app();
    const pdata = build_platform_data(ctx, app);
    const args = new GLib.Variant('(sava{sv})', ['launch-panel', [new GLib.Variant('(sav)', [panel_id, []])], pdata]);
    Gio.DBus.session.call(
        'org.gnome.Settings', '/org/gnome/Settings', 'org.gtk.Actions', 'Activate',
        args, null, Gio.DBusCallFlags.NONE, 15000, null,
        (conn, res) => {
            try {
                conn.call_finish(res);
            } catch (err) {
                console.warn(`[seabed] Settings D-Bus launch failed for ${panel_id}: ${err.message}`);
                try {
                    app?.launch([], ctx);
                } catch (fallback_err) {
                    console.warn(`[seabed] Failed to launch GNOME Settings fallback: ${fallback_err.message}`);
                }
            }
        },
    );
}

export function build_terminal_cli_command(bin, flag, dir_path) {
    return `${GLib.shell_quote(bin)} ${flag}=${GLib.shell_quote(dir_path)}`.replace(/%/g, '%%');
}

export function launch_terminal_app(id, app, dir_path, on_unavailable) {
    const ctx = make_launch_ctx();
    const dbus_spec = TERMINAL_DBUS_APPS[id];
    if (dbus_spec) {
        const [bus, obj, bin] = dbus_spec;
        const pdata = build_platform_data(ctx, app, { cwd: GLib.Variant.new_bytestring(dir_path) });
        const args = new GLib.Variant('(oaaya{sv})', ['/', [bin, `--working-directory=${dir_path}`], pdata]);
        Gio.DBus.session.call(
            bus, obj, 'org.gtk.Application', 'CommandLine', args,
            null, Gio.DBusCallFlags.NONE, 15000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (err) {
                    console.warn(`[seabed] Terminal D-Bus launch failed for ${id}: ${err.message}`);
                    if (is_dbus_unavailable_error(err)) on_unavailable?.();
                }
            },
        );
        return;
    }
    try {
        const spec = TERMINAL_CLI_SPECS[id];
        const exe = app.get_executable() || '';
        const is_flatpak = Boolean(exe) && GLib.path_get_basename(exe) === 'flatpak';
        if (spec && !is_flatpak) {
            const cmd = build_terminal_cli_command(exe || spec[0], spec[1], dir_path);
            if (Gio.AppInfo.create_from_commandline(cmd, id, Gio.AppInfoCreateFlags.NONE).launch([], ctx)) return;
        } else if (app.launch(is_flatpak ? [] : [Gio.File.new_for_path(dir_path)], ctx)) {
            return;
        }
    } catch (err) {
        console.warn(`[seabed] Terminal launch failed for ${id}: ${err.message}`);
    }
    on_unavailable?.();
}

function resolve_terminal_app(id) {
    if (_terminal_cache.has(id)) return _terminal_cache.get(id);
    let app = null;
    try {
        app = GioUnix.DesktopAppInfo.new(id);
    } catch (err) {
        console.warn(`[seabed] Failed to inspect terminal ${id}: ${err.message}`);
    }
    _terminal_cache.set(id, app);
    return app;
}

export function open_dir_in_terminal(dir_path) {
    if (!dir_path) return;
    const try_next = (idx) => {
        if (idx >= TERMINAL_DESKTOP_IDS.length) {
            open_uri_with_ctx(Gio.File.new_for_path(dir_path).get_uri());
            return;
        }
        const id = TERMINAL_DESKTOP_IDS[idx];
        const app = resolve_terminal_app(id);
        if (!app) {
            try_next(idx + 1);
            return;
        }
        launch_terminal_app(id, app, dir_path, () => try_next(idx + 1));
    };
    try_next(0);
}

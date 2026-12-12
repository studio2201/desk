// SPDX-License-Identifier: GPL-3.0-or-later
// Headless behavioural test suite: the extension logic must keep working.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as DG from '../core/desktop/desktop_grid.js';
import * as ER from '../core/desktop/entry_rules.js';
import * as DE from '../shell/desktop/files/desktop_entries.js';
import { build_platform_data, build_terminal_cli_command, launch_terminal_app } from '../shell/desktop/files/desktop_launch.js';
import * as FA from '../shell/desktop/files/file_actions.js';
import * as TS from '../core/ui/tile_style.js';
import * as COL from '../shell/ui/settings/color.js';
import { ARRANGE_ORDERS, ExtensionSettings, ICON_SIZES, START_CORNERS } from '../core/ui/settings/gsettings.js';
import * as PP from '../shell/ui/settings/prefs_pages.js';

const REPO_ROOT = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_path();
const WORKAREA = { x: 0, y: 32, width: 1920, height: 1048 };

function assert(cond, msg) { if (!cond) throw new Error(`Verification failed: ${msg}`); }

function delete_quietly(file) {
    try {
        file.delete(null);
    } catch (_e) {
        /* ignore temp cleanup */
    }
}

function create_test_environment() {
    const tmp_dir = GLib.dir_make_tmp('seabed-verify-XXXXXX');
    const schema_xml = 'org.gnome.shell.extensions.seabed.gschema.xml';
    const dst_xml = Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, schema_xml]));
    Gio.File.new_for_path(GLib.build_filenamev([REPO_ROOT, 'shell', 'schemas', schema_xml])).copy(
        dst_xml, Gio.FileCopyFlags.OVERWRITE, null, null);
    const proc = Gio.Subprocess.new(['glib-compile-schemas', tmp_dir], Gio.SubprocessFlags.NONE);
    assert(proc.wait_check(null), 'glib-compile-schemas');
    const src = Gio.SettingsSchemaSource.new_from_directory(tmp_dir, Gio.SettingsSchemaSource.get_default(), false);
    const mem_backend = Gio.memory_settings_backend_new();
    const ext_settings = new Gio.Settings({
        settings_schema: src.lookup('org.gnome.shell.extensions.seabed', true), backend: mem_backend,
    });
    return { tmp_dir, dst_xml, ext_settings, mem_backend, settings: new ExtensionSettings(ext_settings) };
}

function verify_suite_color_sync(s, tmp_dir, mem_backend) {
    const suite_dir = GLib.build_filenamev([tmp_dir, 'seabed@studio2201.github.io', 'schemas']);
    const suite_comp = GLib.build_filenamev([suite_dir, 'gschemas.compiled']);
    GLib.mkdir_with_parents(suite_dir, 0o755);
    Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, 'gschemas.compiled'])).copy(
        Gio.File.new_for_path(suite_comp), Gio.FileCopyFlags.OVERWRITE, null, null);
    assert(COL.SUITE_COLOR_TARGETS.length === 5 && COL.sync_color_across_suite('#6ad7e1', tmp_dir, mem_backend) === 1 &&
        s.border_color_rgba() === 'rgba(106, 215, 225, 1)', 'suite sync');
    s.reset_defaults();
    for (const p of [suite_comp, suite_dir, GLib.build_filenamev([tmp_dir, 'seabed@studio2201.github.io'])])
        Gio.File.new_for_path(p).delete(null);
}

function verify_settings_and_clamps(s) {
    assert(s.icon_size() === 'standard' && s.start_corner() === 'top-left' && s.arrange_order() === 'NAME' &&
        s.show_home() && s.show_trash() && s.show_volumes() && !s.show_network_volumes(), 'defaults');
    assert(!s.show_hidden_files() && s.show_link_emblem() && !s.single_click_open() && !s.multi_monitor() &&
        s.show_selection_border() && s.border_width() === 2 && s.border_radius() === 12, 'flags & borders');
    assert(ICON_SIZES.length === 4 && START_CORNERS.length === 4 && ARRANGE_ORDERS.length === 5, 'enums');
    const preset_css = PP.BORDER_PRESETS.map(([, css]) => css).join(',');
    assert(PP.BORDER_PRESETS.length === 4 && preset_css === 'rgb(251,184,108),rgb(46,194,126),rgb(106,215,225),rgb(255,0,0)' &&
        TS.ICON_PIXEL_SIZES.standard === 48 && typeof PP.bind_settings_keys === 'function', 'presets');
    s.set_icon_size('large');
    assert(s.icon_size() === 'large' && TS.resolve_icon_pixel_size(s.icon_size()) === 64, 'large icon size');
    s.set_icon_size('invalid');
    assert(s.icon_size() === 'standard' && TS.compute_cell_dimensions('tiny').icon_px === 32, 'fallback icon size');
    s.set_border_width(99);
    s.set_border_radius(99);
    assert(s.border_width() === 8 && s.border_radius() === 24, 'clamp max border width & radius');
    s.set_border_color_rgba('#2ec27e');
    assert(s.border_color_rgba() === 'rgba(46, 194, 126, 1)', 'hex color normalization');
    assert(COL.parse_rgba('#f008').red === 255 && COL.parse_rgba('rgba(10, 20, 30, 50%)').alpha === 0.5, 'hex4 & pct alpha');
    assert(COL.parse_rgba('#zzzzzz').red === 255 && COL.parse_rgba('#zzzzzz').green === 0, 'malformed hex fallback');
    assert(COL.is_dark_rgba(COL.parse_rgba('#111111')) && COL.text_color_for_css('#ffffff') === '#000000', 'luminance');
    assert(COL.format_rgba(COL.parse_rgba('rgb(255,0,0)')) === 'rgba(255, 0, 0, 1)', 'rgba format');
    s.reset_defaults();
    assert(s.icon_size() === 'standard' && s.border_width() === 2 && s.border_radius() === 12, 'reset defaults');
}

function verify_sorting_and_grid(s) {
    const sample = [
        { id: 'f1', name: 'zebra.txt', kind: 'text/plain', size: 100, mtime: 20, is_special: false },
        { id: 'tr', name: 'Trash', kind: 'trash', size: 0, mtime: 0, is_special: true },
        { id: 'f2', name: 'alpha.pdf', kind: 'application/pdf', size: 900, mtime: 50, is_special: false },
        { id: 'hm', name: 'Home', kind: 'home', size: 0, mtime: 0, is_special: true },
    ];
    const by_name = ER.sort_desktop_entries(sample, 'NAME', false);
    assert(by_name[0].id === 'hm' && by_name[1].id === 'tr' && by_name[2].id === 'f2', 'pinned special + NAME sort');
    assert(ER.sort_desktop_entries(sample, 'DESCENDINGNAME', false)[2].id === 'f1', 'DESCENDINGNAME sort');
    assert(ER.sort_desktop_entries(sample, 'MODIFIEDTIME', false)[2].id === 'f2', 'MODIFIEDTIME sort');
    assert(ER.sort_desktop_entries(sample, 'SIZE', false)[2].id === 'f2', 'SIZE sort');
    assert(ER.sort_desktop_entries(sample, 'KIND', true)[0].id === 'f2', 'KIND sort with mixed special folders');
    const [tl, tr, bl, br] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'].map(
        (c) => DG.compute_grid_positions(3, WORKAREA, 112, 108, c, 8));
    assert(tl.length === 3 && tl[0].x === 16 && tl[0].y === 48 && tl[1].y > tl[0].y, 'top-left grid');
    assert(tr[0].x > 1700 && bl[0].y > 900 && br[0].x > 1700 && br[0].y > 900, 'all 4 start corners');
    s.set_icon_slot('f2', 3, 2);
    s.set_icon_slot('stale', 5, 5);
    s.prune_icon_positions(new Set(['f2', 'f1']));
    const custom_pos = DG.compute_grid_positions(by_name, WORKAREA, 112, 108, 'top-left', 8, s.icon_positions());
    const snapped = DG.snap_pixel_to_slot(custom_pos[2].x, custom_pos[2].y, WORKAREA, 112, 108, 'top-left', 8);
    assert(custom_pos[2].col === 3 && custom_pos[2].row === 2 && !s.icon_positions().stale &&
        snapped.col === 3 && snapped.row === 2, 'custom slot, prune & snap');
    s.prune_icon_positions(new Set());
    assert(Object.keys(s.icon_positions()).length === 0 &&
        DG.compute_grid_positions(300, WORKAREA, 112, 108).length === 300, 'prune & >256 grid slots');
    return by_name;
}

function verify_safety_and_mounts() {
    assert(DE.NETWORK_SCHEMES.has('smb') && !DE.NETWORK_SCHEMES.has('mtp') && !DE.NETWORK_SCHEMES.has('gphoto2'), 'schemes');
    assert(DE.is_network_mount({ get_root: () => ({ get_uri_scheme: () => 'sftp' }) }) &&
        !DE.is_network_mount({ get_root: () => ({ get_uri_scheme: () => 'mtp' }) }) &&
        !DE.is_network_mount({ get_root: () => ({ get_uri_scheme: () => 'file' }) }), 'network vs local mounts');
    assert(ER.is_desktop_trust_satisfied('true', 0o644) && ER.is_desktop_trust_satisfied(null, 0o755) &&
        !ER.is_desktop_trust_satisfied(null, 0o644), 'desktop trust rules');
    assert(ER.is_home_desktop_dir('/home/u', '/home/u') && ER.is_home_desktop_dir('/home/u/', '/home/u') &&
        !ER.is_home_desktop_dir('/home/u/Desktop', '/home/u'), 'home desktop guard');
}

async function verify_styles_and_gicon(tmp_dir) {
    const ts = TS.build_tile_inline_style({ width: 112, selected: true, border_width: 2 });
    assert(ts.includes('2px solid') && ts.includes('width: 100px;') && !ts.includes('height:'), 'compact tile style');
    const ps = TS.build_drop_preview_inline_style(
        { width: 112, icon_px: 48, border_width: 2, border_radius: 12, border_color: '#2ec27e' });
    assert(ps.includes('width: 100px;') && ps.includes('height: 71px;') && ps.includes('padding: 6px 4px;'), 'preview');
    const tiny_dims = TS.compute_cell_dimensions('tiny');
    const tiny_lh = TS.compute_tile_label_max_height(tiny_dims, 8);
    assert(tiny_lh % 18 === 0 && 16 + 4 + 4 + tiny_dims.icon_px + tiny_lh <= tiny_dims.height, 'tiny bw=8 fits');
    const tiny_ts = TS.build_tile_inline_style({ width: tiny_dims.width, selected: true, border_width: 8 });
    assert(tiny_ts.includes('width: 68px;') && tiny_ts.includes('padding: 2px 4px;'), 'tiny bw=8 width & padding');
    assert(TS.build_label_inline_style(true).includes('#12161c') &&
        TS.build_label_inline_style(false).includes('#f6f8fa'), 'label');
    const rect_png = GLib.build_filenamev([tmp_dir, 'rect.png']);
    const rect_pb = (await import('gi://GdkPixbuf')).default.Pixbuf.new(0, true, 8, 40, 80);
    rect_pb.fill(0xff0000ff);
    rect_pb.savev(rect_png, 'png', [], []);
    const sq_icon = DE.load_square_image_gicon(rect_png);
    assert(sq_icon instanceof Gio.Icon && sq_icon.get_width() === 128 && sq_icon.get_height() === 128, 'square image gicon');
    delete_quietly(Gio.File.new_for_path(rect_png));
}

function verify_uri_and_drop_slots(by_name) {
    const parsed_uris = ER.parse_uri_list('# c\r\nfile:///a.txt\r\nfile:///b.txt\t10:20\r\nfile:///a.txt\n');
    assert(parsed_uris.length === 2 && parsed_uris[0] === 'file:///a.txt' && parsed_uris[1] === 'file:///b.txt', 'uri');
    const layout = { workarea: WORKAREA, cell_width: 112, cell_height: 108, start_corner: 'top-left', gap: 8 };
    const drop_slots = DG.compute_dropped_file_slots(
        { count: 3, start_col: 2, start_row: 7, custom_slots: { existing: { col: 3, row: 0 } } }, layout);
    assert(drop_slots.length === 3 && drop_slots[0].col === 2 && drop_slots[1].col === 3 && drop_slots[1].row === 1, 'wrap');
    const auto_slots = DG.compute_dropped_file_slots(
        { count: 2, start_col: 0, start_row: 0, custom_slots: {}, entries: by_name }, layout);
    assert(auto_slots.length === 2 && auto_slots[0].col === 0 && auto_slots[0].row === 4 && auto_slots[1].row === 5, 'auto');
    const nan_slots = DG.compute_dropped_file_slots(
        { count: 2, start_col: Number.NaN, start_row: Number.NaN }, { workarea: WORKAREA, cell_width: 112, cell_height: 108 });
    assert(nan_slots.length === 2 && Number.isFinite(nan_slots[0].x) && Number.isFinite(nan_slots[0].y), 'NaN coords');
    const swapped = DG.resolve_tile_slot_drop({
        src_id: 'f1', target_col: 0, target_row: 0,
        sorted: [{ id: 'f2' }, { id: 'f1' }], coords: [{ col: 0, row: 0 }, { col: 0, row: 1 }],
        custom_slots: { f2: { col: 0, row: 0 }, stale: { col: 0, row: 0 } },
    }, layout);
    assert(swapped.f1.col === 0 && swapped.f1.row === 0 && swapped.f2.row === 1 &&
        `${swapped.stale.col},${swapped.stale.row}` !== '0,0', 'slot collision resolved without duplicates');
}

async function verify_launch_and_gio(tmp_dir) {
    DE.clear_thumb_cache();
    const tf = (n) => Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, n]));
    const lp = tf('test.desktop').get_path();
    GLib.file_set_contents(lp, '[Desktop Entry]\nType=Link\nName=Docs\nURL=https://example.org\nIcon=web-browser\n');
    const le = { name: 'test.desktop', gicon: null };
    DE.parse_desktop_launcher(le, lp, 'test.desktop', null);
    assert(le.link_url === 'https://example.org' && le.name === 'Docs' && le.gicon, 'Type=Link');
    const pdata = build_platform_data({ get_startup_notify_id: () => 'tok-42' }, { get_id: () => 'a.desktop' });
    assert(pdata['activation-token']?.unpack() === 'tok-42' && pdata['desktop-startup-id']?.unpack() === 'tok-42', 'token');
    assert(FA.is_dbus_unavailable_error(Gio.DBusError.new_for_dbus_error('org.freedesktop.DBus.Error.ServiceUnknown', 'x')) &&
        !FA.is_dbus_unavailable_error(new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT, 't')), 'dbus err guard');
    const [col_new, src_d] = ['col_new.txt', 'src_d'].map(tf);
    const [sub_d, dst_d, mov_d] = [src_d.get_child('sub'), tf('dst_d'), tf('mov_d')];
    sub_d.make_directory_with_parents(null);
    GLib.file_set_contents(sub_d.get_child('a.txt').get_path(), 'hello');
    src_d.get_child('lnk').make_symbolic_link(sub_d.get_child('a.txt').get_path(), null);
    const run_gio = (pairs, is_copy) => new Promise((res) => FA.fallback_gio_pairs_async(pairs, is_copy, res));
    assert(await run_gio([[src_d, dst_d]], true) === true && dst_d.get_child('sub').get_child('a.txt').query_exists(null) &&
        GLib.file_test(dst_d.get_child('lnk').get_path(), GLib.FileTest.IS_SYMLINK), 'recursive GIO copy & symlink');
    assert(await run_gio([[dst_d, mov_d]], false) === true && !dst_d.query_exists(null) &&
        mov_d.get_child('sub').get_child('a.txt').query_exists(null), 'GIO move');
    const ok_col = await run_gio([
        [sub_d.get_child('a.txt'), mov_d.get_child('sub').get_child('a.txt')], [sub_d.get_child('a.txt'), col_new],
    ], true);
    assert(await run_gio([], true) === true && ok_col === false, 'empty succeeds and collision reports ok=false');
    assert(await new Promise((r) => FA.move_uris_to_target([tf('missing-trash').get_uri()], 'trash:///', r)) === false, 'tr');
    const cmd = build_terminal_cli_command('kitty', '--directory', '/tmp/100%f');
    const app_cmd = Gio.AppInfo.create_from_commandline(cmd, 'kitty.desktop', Gio.AppInfoCreateFlags.NONE);
    assert(cmd.includes('100%%f') && app_cmd.get_commandline().includes('100%%f'), 'percent escape');
    let [fp_files, fp_unavail] = [null, 0];
    const fp_app = { get_executable: () => '/usr/bin/flatpak', launch: (f) => !(fp_files = f) };
    launch_terminal_app('kitty.desktop', fp_app, '/tmp/100%f', () => (fp_unavail += 1));
    assert(Array.isArray(fp_files) && fp_files.length === 0 && fp_unavail === 1, 'flatpak skips --working-directory');
    for (const p of [mov_d.get_child('sub').get_child('a.txt'), mov_d.get_child('sub'), mov_d.get_child('lnk'), mov_d,
        col_new, sub_d.get_child('a.txt'), sub_d, src_d.get_child('lnk'), src_d, tf('test.desktop')]) delete_quietly(p);
}

async function verify_gtk_pages(ext_settings, settings) {
    const [Gtk, Adw] = [(await import('gi://Gtk?version=4.0')).default, (await import('gi://Adw?version=1')).default];
    if (!Gtk.init_check()) return;
    Adw.init();
    const [signals, cleanups] = [[], []];
    const [page_ap, page_ab] = [PP.build_appearance_page(ext_settings, settings, signals, cleanups), PP.build_about_page()];
    assert(page_ap.get_title() === 'Appearance & Borders' && page_ab.get_title() === 'About & Support' &&
        cleanups.length === 1, 'GTK4 pages & cleanup hook');
    let roots = [page_ap, page_ab];
    try {
        const gres = '/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource';
        if (Gio.File.new_for_path(gres).query_exists(null)) {
            Gio.resources_register(Gio.Resource.load(gres));
            const { default: SeabedPreferences } = await import('../shell/prefs.js');
            const prefs = Object.create(SeabedPreferences.prototype);
            prefs.getSettings = () => ext_settings;
            const win = new Adw.PreferencesWindow();
            prefs.fillPreferencesWindow(win);
            roots = [win];
        }
    } catch (e) {
        if (String(e).includes('Verification failed')) throw e;
    }
    const walk_labels = (w) => {
        if (w instanceof Gtk.Label) {
            const txt = w.get_text() || '';
            assert(!txt.includes('&amp;') && (!w.get_visible() || txt.trim().length > 0), `Label: ${txt}`);
        }
        for (let c = w?.get_first_child?.(); c; c = c.get_next_sibling?.()) walk_labels(c);
    };
    for (const r of roots) walk_labels(r);
    for (const [obj, sig] of signals) obj.disconnect(sig);
    for (const fn of cleanups) fn();
}

const env = create_test_environment();
try {
    verify_suite_color_sync(env.settings, env.tmp_dir, env.mem_backend);
    verify_settings_and_clamps(env.settings);
    const by_name = verify_sorting_and_grid(env.settings);
    verify_safety_and_mounts();
    await verify_styles_and_gicon(env.tmp_dir);
    verify_uri_and_drop_slots(by_name);
    await verify_launch_and_gio(env.tmp_dir);
    await verify_gtk_pages(env.ext_settings, env.settings);
} finally {
    const comp = Gio.File.new_for_path(GLib.build_filenamev([env.tmp_dir, 'gschemas.compiled']));
    for (const p of [env.dst_xml, comp, Gio.File.new_for_path(env.tmp_dir)]) delete_quietly(p);
}
print('OK: the headless behavioural suite passed.');

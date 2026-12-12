// SPDX-License-Identifier: GPL-3.0-or-later
// Headless behavioural test suite: the extension logic must keep working.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {
    compute_dropped_file_slots, compute_grid_positions, is_desktop_trust_satisfied,
    is_home_desktop_dir, parse_uri_list, snap_pixel_to_slot, sort_desktop_entries,
} from '../core/desktop/desktop_grid.js';
import { NETWORK_SCHEMES, is_network_mount, load_square_image_gicon } from '../shell/desktop/file_scanner.js';
import {
    ICON_PIXEL_SIZES,
        build_drop_preview_inline_style,
        build_label_inline_style, build_tile_inline_style, compute_cell_dimensions, resolve_icon_pixel_size,
} from '../core/ui/tile_style.js';
import { SUITE_COLOR_TARGETS,
    format_rgba, is_dark_rgba, parse_rgba, sync_color_across_suite, text_color_for_css } from '../shell/ui/settings/color.js';
import { ARRANGE_ORDERS, ExtensionSettings, ICON_SIZES, START_CORNERS } from '../core/ui/settings/gsettings.js';
import { BORDER_PRESETS,
    bind_settings_keys, build_about_page, build_appearance_page } from '../shell/ui/settings/prefs_pages.js';
const DECODER = new TextDecoder('utf-8');
const REPO_ROOT = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_path();
const CODE_ROOTS = ['core', 'shell'].map((name) => GLib.build_filenamev([REPO_ROOT, name]));
const WORKAREA = { x: 0, y: 32, width: 1920, height: 1048 };
const is_code = (file) => CODE_ROOTS.some((root) => file.startsWith(root + '/'));
function assert(cond, msg) { if (!cond) throw new Error(`Verification failed: ${msg}`); }

function create_test_environment() {
    const tmp_dir = GLib.dir_make_tmp('seabed-verify-XXXXXX'), schema_xml = 'org.gnome.shell.extensions.seabed.gschema.xml';
    const dst_xml = Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, schema_xml]));
    Gio.File.new_for_path(GLib.build_filenamev([REPO_ROOT,
        'shell', 'schemas', schema_xml])).copy(dst_xml, Gio.FileCopyFlags.OVERWRITE, null, null);
    assert(Gio.Subprocess.new(['glib-compile-schemas',
        tmp_dir], Gio.SubprocessFlags.NONE).wait_check(null), 'glib-compile-schemas');
    const src = Gio.SettingsSchemaSource.new_from_directory(tmp_dir, Gio.SettingsSchemaSource.get_default(), false);
    const mem_backend = Gio.memory_settings_backend_new();
    const ext_settings = new Gio.Settings({ settings_schema: src.lookup('org.gnome.shell.extensions.seabed',
        true), backend: mem_backend });
    return { tmp_dir, dst_xml, ext_settings, mem_backend, settings: new ExtensionSettings(ext_settings) };
}

function verify_suite_color_sync(settings, tmp_dir, mem_backend) {
    const suite_dir = GLib.build_filenamev([tmp_dir,
        'seabed@studio2201.github.io', 'schemas']), suite_comp = GLib.build_filenamev([suite_dir, 'gschemas.compiled']);
    GLib.mkdir_with_parents(suite_dir, 0o755);
    Gio.File.new_for_path(GLib.build_filenamev([tmp_dir,
        'gschemas.compiled'])).copy(Gio.File.new_for_path(suite_comp), Gio.FileCopyFlags.OVERWRITE, null, null);
    assert(SUITE_COLOR_TARGETS.length === 5 &&
        sync_color_across_suite('#6ad7e1',
            tmp_dir, mem_backend) === 1 && settings.border_color_rgba() === 'rgba(106, 215, 225, 1)', 'suite sync');
    settings.reset_defaults();
    for (const p of [suite_comp,
        suite_dir, GLib.build_filenamev([tmp_dir, 'seabed@studio2201.github.io'])]) Gio.File.new_for_path(p).delete(null);
}

function verify_default_settings(settings) {
    assert(settings.icon_size() === 'standard' &&
        settings.start_corner() === 'top-left' && settings.arrange_order() === 'NAME', 'defaults');
    assert(settings.show_home() && settings.show_trash() &&
        settings.show_volumes() && !settings.show_network_volumes(), 'special defaults');
    assert(!settings.show_hidden_files() && settings.show_link_emblem() &&
        !settings.single_click_open() && !settings.multi_monitor(), 'file flags');
    assert(settings.show_selection_border() &&
        settings.border_width() === 2 && settings.border_radius() === 12, 'border defaults');
    assert(ICON_SIZES.length === 4 &&
        START_CORNERS.length === 4 && ARRANGE_ORDERS.length === 5, 'enums');
    const preset_css = BORDER_PRESETS.map(([, css]) => css).join(',');
    assert(BORDER_PRESETS.length === 4 &&
        preset_css === 'rgb(251,184,108),rgb(46,194,126),rgb(106,215,225),rgb(255,0,0)' &&
        ICON_PIXEL_SIZES.standard === 48 && typeof bind_settings_keys === 'function', 'presets');
}

function verify_network_mounts() {
    assert(NETWORK_SCHEMES.has('smb') &&
        !NETWORK_SCHEMES.has('mtp') && !NETWORK_SCHEMES.has('gphoto2'), 'schemes');
    assert(is_network_mount({ get_root: () => ({ get_uri_scheme: () => 'sftp' }) }), 'sftp network mount');
    assert(!is_network_mount({ get_root: () => ({ get_uri_scheme: () => 'mtp' }) }), 'mtp removable mount');
    assert(!is_network_mount({ get_root: () => ({ get_uri_scheme: () => 'file' }) }), 'local file mount');
}

function verify_setting_clamps(settings) {
    settings.set_icon_size('large'); assert(settings.icon_size() === 'large' &&
        resolve_icon_pixel_size(settings.icon_size()) === 64, 'large icon size');
    settings.set_icon_size('invalid'); assert(settings.icon_size() === 'standard' &&
        compute_cell_dimensions('tiny').icon_px === 32, 'fallback icon size');
    settings.set_border_width(99); assert(settings.border_width() === 8, 'clamp max border width');
    settings.set_border_radius(99); assert(settings.border_radius() === 24, 'clamp max border radius');
    settings.set_border_color_rgba('#2ec27e'); assert(settings.border_color_rgba() === 'rgba(46, 194, 126, 1)',
        'hex color normalization');
    assert(parse_rgba('#f008').red === 255 && parse_rgba('rgba(10, 20, 30, 50%)').alpha === 0.5, 'hex4 & pct alpha');
    assert(parse_rgba('#zzzzzz').red === 255 && parse_rgba('#zzzzzz').green === 0, 'malformed hex fallback');
    assert(is_dark_rgba(parse_rgba('#111111')) && text_color_for_css('#ffffff') === '#000000', 'luminance');
    assert(format_rgba(parse_rgba('rgb(255,0,0)')) === 'rgba(255, 0, 0, 1)', 'rgba format');
    settings.reset_defaults();
    assert(settings.icon_size() === 'standard' && settings.border_width() === 2 &&
        settings.border_radius() === 12, 'reset defaults');
}

function verify_entry_sorting() {
    const sample = [
        { id: 'f1', name: 'zebra.txt', kind: 'text/plain', size: 100, mtime: 20, is_special: false },
        { id: 'tr', name: 'Trash', kind: 'trash', size: 0, mtime: 0, is_special: true },
        { id: 'f2', name: 'alpha.pdf', kind: 'application/pdf', size: 900, mtime: 50, is_special: false },
        { id: 'hm', name: 'Home', kind: 'home', size: 0, mtime: 0, is_special: true },
    ];
    const by_name = sort_desktop_entries(sample, 'NAME', false);
    assert(by_name[0].id === 'hm' && by_name[1].id === 'tr' && by_name[2].id === 'f2', 'pinned special + NAME sort');
    assert(sort_desktop_entries(sample, 'DESCENDINGNAME', false)[2].id === 'f1', 'DESCENDINGNAME sort');
    assert(sort_desktop_entries(sample, 'MODIFIEDTIME', false)[2].id === 'f2', 'MODIFIEDTIME sort');
    assert(sort_desktop_entries(sample, 'SIZE', false)[2].id === 'f2', 'SIZE sort');
    assert(sort_desktop_entries(sample, 'KIND', true)[0].id === 'f2', 'KIND sort with mixed special folders');
    return by_name;
}

function verify_grid_layout(settings, by_name) {
    const tl = compute_grid_positions(3,
        WORKAREA, 112, 108, 'top-left', 8), tr = compute_grid_positions(3, WORKAREA, 112, 108, 'top-right', 8);
    const bl = compute_grid_positions(3,
        WORKAREA, 112, 108, 'bottom-left', 8), br = compute_grid_positions(3, WORKAREA, 112, 108, 'bottom-right', 8);
    assert(tl.length === 3 && tl[0].x === 16 && tl[0].y === 48 && tl[1].y > tl[0].y, 'top-left grid');
    assert(tr[0].x > 1700 && bl[0].y > 900 && br[0].x > 1700 && br[0].y > 900, 'all 4 start corners');
    settings.set_icon_slot('f2', 3, 2);
    settings.set_icon_slot('stale', 5, 5);
    settings.prune_icon_positions(new Set(['f2', 'f1']));
    const custom_pos = compute_grid_positions(by_name, WORKAREA, 112, 108, 'top-left', 8, settings.icon_positions());
    assert(custom_pos[2].col === 3 && custom_pos[2].row === 2 && !settings.icon_positions().stale, 'custom slot & prune');
    const snapped = snap_pixel_to_slot(custom_pos[2].x, custom_pos[2].y, WORKAREA, 112, 108, 'top-left', 8);
    assert(snapped.col === 3 && snapped.row === 2, 'snap pixel to grid slot');
    settings.prune_icon_positions(new Set());
    assert(Object.keys(settings.icon_positions()).length === 0, 'prune empty desktop positions');
    assert(compute_grid_positions(300, WORKAREA, 112, 108).length === 300, 'supports >256 grid slots');
}

function verify_safety_guards() {
    assert(is_desktop_trust_satisfied('true', 0o644), 'trusted metadata attr satisfies trust');
    assert(is_desktop_trust_satisfied(null, 0o755), 'executable bit satisfies trust');
    assert(!is_desktop_trust_satisfied(null, 0o644), 'untrusted non-exec desktop file rejected');
    assert(is_home_desktop_dir('/home/u', '/home/u') && is_home_desktop_dir('/home/u/', '/home/u'), 'home desktop');
    assert(!is_home_desktop_dir('/home/u/Desktop', '/home/u'), 'subdir Desktop allowed');
}

function verify_icon_styles() {
    const ts = build_tile_inline_style({ width: 112, selected: true, border_width: 2 });
    assert(ts.includes('2px solid') && ts.includes('width: 100px;') && !ts.includes('height:'), 'compact tile style');
    const ps = build_drop_preview_inline_style({ width: 112,
        icon_px: 48, border_width: 2, border_radius: 12, border_color: '#2ec27e' });
    assert(ps.includes('width: 100px;') &&
        ps.includes('height: 71px;') && ps.includes('padding: 6px 4px;'), 'drop preview style');
    assert(build_label_inline_style(true).includes('#12161c') &&
        build_label_inline_style(false).includes('#f6f8fa'), 'label');
}

async function verify_gicon_asset(tmp_dir) {
    const rect_png = GLib.build_filenamev([tmp_dir, 'rect.png']), GdkPixbuf = (await import('gi://GdkPixbuf')).default;
    const rect_pb = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, 40, 80);
    rect_pb.fill(0xff0000ff); rect_pb.savev(rect_png, 'png', [], []);
    const sq_icon = load_square_image_gicon(rect_png);
    assert(sq_icon instanceof Gio.Icon &&
        sq_icon.get_width() === 128 && sq_icon.get_height() === 128, 'square image gicon');
    try { Gio.File.new_for_path(rect_png).delete(null); } catch (_e) { /* ignore */ }
}

function verify_uri_parsing() {
    const parsed_uris = parse_uri_list('# comment\r\nfile:///home/user/a.txt\r\n' +
        'file:///home/user/b.txt\t10:20:30:40\r\nfile:///home/user/a.txt\n');
    assert(parsed_uris.length === 2 &&
        parsed_uris[0] === 'file:///home/user/a.txt' && parsed_uris[1] === 'file:///home/user/b.txt', 'parse_uri_list');
}

function verify_drop_slots(by_name) {
    const drop_slots = compute_dropped_file_slots({
        count: 3, start_col: 2, start_row: 7, custom_slots: { existing: { col: 3, row: 0 } },
    }, {
        workarea: WORKAREA, cell_width: 112, cell_height: 108, start_corner: 'top-left', gap: 8,
    });
    assert(drop_slots.length === 3 &&
        drop_slots[0].col === 2 &&
        drop_slots[0].row === 7 &&
            drop_slots[1].col === 3 && drop_slots[1].row === 1, 'compute_dropped_file_slots wrap & occupancy');
    const auto_slots = compute_dropped_file_slots({
        count: 2, start_col: 0, start_row: 0, custom_slots: {}, entries: by_name,
    }, {
        workarea: WORKAREA, cell_width: 112, cell_height: 108, start_corner: 'top-left', gap: 8,
    });
    assert(auto_slots.length === 2 &&
        auto_slots[0].col === 0 && auto_slots[0].row === 4 && auto_slots[1].row === 5, 'auto occupancy');
    const nan_slots = compute_dropped_file_slots(
        { count: 2, start_col: Number.NaN, start_row: Number.NaN },
        { workarea: WORKAREA, cell_width: 112, cell_height: 108 },
    );
    assert(nan_slots.length === 2 && Number.isFinite(nan_slots[0].x) && Number.isFinite(nan_slots[0].y),
        'NaN start coords sanitized');
}

async function verify_gtk_pages(ext_settings, settings) {
    const Gtk = (await import('gi://Gtk?version=4.0')).default, Adw = (await import('gi://Adw?version=1')).default;
    if (!Gtk.init_check()) return;
    Adw.init();
    const signals = [], page_ap = build_appearance_page(ext_settings, settings, signals), page_ab = build_about_page();
    assert(page_ap.get_title() === 'Appearance & Borders' && page_ab.get_title() === 'About & Support', 'GTK4 pages');
    let root_to_walk = [page_ap, page_ab];
    try {
        const gres = '/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource';
        if (Gio.File.new_for_path(gres).query_exists(null)) {
            Gio.resources_register(Gio.Resource.load(gres));
            const { default: SeabedPreferences } = await import('../shell/prefs.js');
            const prefs = Object.create(SeabedPreferences.prototype), win = new Adw.PreferencesWindow();
            prefs.getSettings = () => ext_settings; prefs.fillPreferencesWindow(win); root_to_walk = [win];
        }
    } catch (e) { if (String(e).includes('Verification failed')) throw e; }
    const walk_labels = (w) => {
        if (!w) return;
        if (w instanceof Gtk.Label) {
            const txt = w.get_text() || '';
            assert(!txt.includes('&amp;'), `Unescaped &amp; in rendered Gtk.Label text: ${txt}`);
            if (w.get_visible()) assert(txt.trim().length > 0, 'Empty visible Gtk.Label');
        }
        for (let c = w.get_first_child?.(); c; c = c.get_next_sibling?.()) walk_labels(c);
    };
    for (const r of root_to_walk) walk_labels(r);
    for (const [obj, sig] of signals) obj.disconnect(sig);
}

async function verify_behavioral_and_gtk_suite() {
    const { tmp_dir, dst_xml, ext_settings, mem_backend, settings } = create_test_environment();
    try {
        verify_suite_color_sync(settings, tmp_dir, mem_backend);
        verify_default_settings(settings);
        verify_network_mounts();
        verify_setting_clamps(settings);
        const by_name = verify_entry_sorting();
        verify_grid_layout(settings, by_name);
        verify_safety_guards();
        verify_icon_styles();
        await verify_gicon_asset(tmp_dir);
        verify_uri_parsing();
        verify_drop_slots(by_name);
        await verify_gtk_pages(ext_settings, settings);
    } finally {
        for (const p of [dst_xml,
            Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, 'gschemas.compiled'])), Gio.File.new_for_path(tmp_dir)]) {
            try { p.delete(null); } catch (_e) { /* ignore */ }
        }
    }
}

await verify_behavioral_and_gtk_suite();
print('OK: the headless behavioural suite passed.');

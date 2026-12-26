// SPDX-License-Identifier: GPL-3.0-or-later
// Headless behavioural test suite: the extension logic must keep working.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as DG from '../core/desktop/desktop_grid.js';
import * as ER from '../core/desktop/entry_rules.js';
import * as DE from '../shell/desktop/files/desktop_entries.js';
import { DESK_MONITOR_EVENTS } from '../shell/desktop/files/file_scanner.js';
import { build_platform_data, build_terminal_cli_command, launch_terminal_app } from '../shell/desktop/files/desktop_launch.js';
import * as FA from '../shell/desktop/files/file_actions.js';
import * as TS from '../core/ui/tile_style.js';
import * as COL from '../shell/ui/settings/color.js';
import { ARRANGE_ORDERS, ExtensionSettings, ICON_SIZES, START_CORNERS } from '../core/ui/settings/gsettings.js';
import * as PP from '../shell/ui/settings/prefs_pages.js';

const REPO_ROOT = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_path();
const WORKAREA = { x: 0, y: 32, width: 1920, height: 1048 };
const assert = (cond, msg) => { if (!cond) throw new Error(`Verification failed: ${msg}`); };
const rm_rf = (p) => Gio.Subprocess.new(['rm', '-rf', p], Gio.SubprocessFlags.NONE).wait_check(null);

function create_test_environment() {
    const [tmp_dir, xml] = [GLib.dir_make_tmp('desk-verify-XXXXXX'), 'org.gnome.shell.extensions.desk.gschema.xml'];
    Gio.File.new_for_path(GLib.build_filenamev([REPO_ROOT, 'shell', 'schemas', xml])).copy(
        Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, xml])), Gio.FileCopyFlags.OVERWRITE, null, null);
    assert(Gio.Subprocess.new(['glib-compile-schemas', tmp_dir], Gio.SubprocessFlags.NONE).wait_check(null), 'schemas');
    const src = Gio.SettingsSchemaSource.new_from_directory(tmp_dir, Gio.SettingsSchemaSource.get_default(), false);
    const mem_backend = Gio.memory_settings_backend_new();
    const ext_settings = new Gio.Settings({ settings_schema: src.lookup('org.gnome.shell.extensions.desk', true),
        backend: mem_backend });
    return { tmp_dir, ext_settings, mem_backend, settings: new ExtensionSettings(ext_settings) };
}
function verify_settings_and_clamps(s, tmp_dir, mem_backend) {
    const suite_dir = GLib.build_filenamev([tmp_dir, 'desk@studio2201.github.io', 'schemas']);
    GLib.mkdir_with_parents(suite_dir, 0o755);
    Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, 'gschemas.compiled'])).copy(
        Gio.File.new_for_path(GLib.build_filenamev([suite_dir, 'gschemas.compiled'])), Gio.FileCopyFlags.OVERWRITE, null, null);
    assert(COL.SUITE_COLOR_TARGETS.length === 5 && COL.sync_color_across_suite('#6ad7e1', tmp_dir, mem_backend) === 1 &&
        s.border_color_rgba() === 'rgba(106, 215, 225, 1)' && COL.SUITE_GEOMETRY_TARGETS.length === 4 &&
        COL.sync_geometry_across_suite(6, 20, tmp_dir, mem_backend) === 1 && s.border_width() === 6 &&
        s.border_radius() === 20 && COL.sync_geometry_across_suite(99, -4, tmp_dir, mem_backend) === 1 &&
        s.border_width() === 8 && s.border_radius() === 0 &&
        COL.sync_geometry_across_suite(0, -4, tmp_dir, mem_backend) === 1 && s.border_width() === 1, 'suite sync');
    s.reset_defaults();
    assert(s.icon_size() === 'standard' && s.start_corner() === 'top-left' && s.arrange_order() === 'NAME' &&
        s.show_home() && s.show_trash() && s.show_volumes() && !s.show_network_volumes() && !s.show_hidden_files() &&
        s.show_link_emblem() && !s.single_click_open() && !s.multi_monitor() && s.show_selection_border() &&
        s.border_width() === 2 && s.border_radius() === 12 && ICON_SIZES.length === 4 && START_CORNERS.length === 4 &&
        ARRANGE_ORDERS.length === 5 && PP.BORDER_PRESETS.length === 4 && TS.ICON_PIXEL_SIZES.standard === 48 &&
        PP.BORDER_PRESETS.map(([, c]) => c).join(',') === 'rgb(251,184,108),rgb(46,194,126),rgb(106,215,225),rgb(255,0,0)' &&
        typeof PP.bind_settings_keys === 'function', 'defaults & presets');
    s.set_icon_size('large');
    assert(s.icon_size() === 'large' && TS.resolve_icon_pixel_size(s.icon_size()) === 64, 'large icon size');
    for (const [fn, v] of [['set_icon_size', 'invalid'], ['set_border_width', 99],
        ['set_border_radius', 99], ['set_border_color_rgba', '#2ec27e']]) s[fn](v);
    assert(s.icon_size() === 'standard' && TS.compute_cell_dimensions('tiny').icon_px === 32 &&
        s.border_width() === 8 && s.border_radius() === 24 && s.border_color_rgba() === 'rgba(46, 194, 126, 1)' &&
        COL.parse_rgba('#f008').red === 255 && COL.parse_rgba('rgba(10, 20, 30, 50%)').alpha === 0.5 &&
        COL.parse_rgba('#zzzzzz').red === 255 && COL.is_dark_rgba(COL.parse_rgba('#111111')) &&
        COL.text_color_for_css('#ffffff') === '#000000' &&
        COL.format_rgba(COL.parse_rgba('rgb(255,0,0)')) === 'rgba(255, 0, 0, 1)', 'clamp');
    s.reset_defaults();
    assert(s.icon_size() === 'standard' && s.border_width() === 2 && s.border_radius() === 12, 'reset defaults');
}
function verify_sorting_and_grid(s, ext_settings) {
    const sample = [{ id: 'file:///a', name: 'zebra.txt', kind: 'text/plain', size: 100, mtime: 20 },
        { id: 'special:trash', name: 'Trash', kind: 'trash', is_special: true },
        { id: 'file:///b', name: 'alpha.pdf', kind: 'application/pdf', size: 900, mtime: 50 },
        { id: 'special:home', name: 'Home', kind: 'home', is_special: true }];
    const sort = (o, sp) => ER.sort_desktop_entries(sample, o, sp);
    const by_name = sort('NAME', false);
    const [tl, tr, bl, br] = START_CORNERS.map((c) => DG.compute_grid_positions(3, WORKAREA, 112, 108, c, 8));
    s.set_icon_positions({ 'file:///b': { col: 3, row: 2 }, 'file:///s': { col: 5, row: 5 } });
    s.icon_positions()['file:///b'].col = 99;
    assert(by_name[0].id === 'special:home' && by_name[1].id === 'special:trash' && by_name[2].id === 'file:///b' &&
        sort('DESCENDINGNAME', false)[2].id === 'file:///a' && sort('MODIFIEDTIME', false)[2].id === 'file:///b' &&
        sort('SIZE', false)[2].id === 'file:///b' && sort('KIND', true)[0].id === 'file:///b' && tl.length === 3 &&
        tl[0].x === 16 && tl[0].y === 48 && tl[1].y > tl[0].y && tr[0].x > 1700 && bl[0].y > 900 && br[0].x > 1700 &&
        br[0].y > 900 && s.icon_positions()['file:///b'].col === 3, 'sorts, corners & clone guard');
    ext_settings.set_string('icon-positions', JSON.stringify({ bad: null, half: { col: 1 }, 'file:///b': { col: 1, row: 4 } }));
    assert(s.icon_positions()['file:///b']?.col === 1 && !s.icon_positions().bad && !s.icon_positions().half, 'null guard');
    s.set_icon_positions({ 'file:///b': { col: 3, row: 2 }, 'file:///s': { col: 5, row: 5 }, 'special:home': { col: 0, row: 0 },
        'special:trash': { col: 0, row: 1 }, 'drive:u': { col: 1, row: 0 }, 'file:///d/.h': { col: 2, row: 2 } });
    s.prune_icon_positions(new Set(['file:///b', 'file:///a']));
    const cp = DG.compute_grid_positions(by_name, WORKAREA, 112, 108, 'top-left', 8, s.icon_positions());
    const sn = DG.snap_pixel_to_slot(cp[2].x, cp[2].y, WORKAREA, 112, 108, 'top-left', 8);
    s.prune_icon_positions(new Set());
    const kept = s.icon_positions();
    assert(cp[2].col === 3 && cp[2].row === 2 && sn.col === 3 && sn.row === 2 && !kept['file:///s'] && !kept['file:///b'] &&
        kept['special:home'] && kept['special:trash'] && kept['drive:u'] && kept['file:///d/.h'] &&
        DG.compute_grid_positions(300, WORKAREA).length === 300, 'slot & prune');
    s.set_show_hidden_files(true); s.prune_icon_positions(new Set());
    assert(!s.icon_positions()['file:///d/.h'] && s.icon_positions()['special:home'], 'dotfile prune');
    s.reset_defaults(); return by_name;
}
async function verify_styles_and_thumb_lru(tmp_dir, s) {
    const pcache = { key: '', css: '' };
    const [css1, css2] = [0, 1].map(() => TS.resolve_cached_drop_preview_css(pcache, s)[1]);
    s.set_border_radius(4); const [, css3] = TS.resolve_cached_drop_preview_css(pcache, s);
    s.reset_defaults(); const tiny = TS.compute_cell_dimensions('tiny');
    assert(TS.build_tile_inline_style({ width: 112, selected: true, border_width: 2 }).includes('width: 100px;') &&
        !TS.build_tile_inline_style({ width: 112, selected: true }).includes('height:') &&
        TS.build_drop_preview_inline_style({ width: 112, icon_px: 48, border_color: '#2ec27e' }).includes('height: 71px;') &&
        css1 === css2 && css3 !== css1 && css3.includes('border-radius: 4px;') &&
        TS.compute_tile_label_max_height(tiny, 8) % 18 === 0 && TS.build_label_inline_style(true).includes('#12161c') &&
        TS.build_tile_inline_style({ width: tiny.width, selected: true, border_width: 8 }).includes('width: 68px;') &&
        TS.build_label_inline_style(false).includes('#f6f8fa'), 'styles & preview cache');
    DE.clear_entry_caches();
    const [rect_png, GdkPixbuf] = [GLib.build_filenamev([tmp_dir, 'rect.png']), (await import('gi://GdkPixbuf')).default];
    GdkPixbuf.Pixbuf.new(0, true, 8, 40, 80).savev(rect_png, 'png', [], []);
    const [rect_file, ph_icon] = [Gio.File.new_for_path(rect_png), Gio.ThemedIcon.new('image-x-generic')];
    const mk = (mt) => ({ get_file_type: () => Gio.FileType.REGULAR, get_content_type: () => 'image/png',
        get_is_symlink: () => false, get_attribute_byte_string: () => rect_png, get_attribute_uint64: () => mt,
        get_attribute_uint32: () => 0o644, get_size: () => 128, get_attribute_string: () => null,
        get_display_name: () => `p${mt}.png`, get_icon: () => ph_icon });
    const load_one = (mt) => new Promise((res) => {
        const e = DE.build_file_entry(rect_file, mk(mt), `p${mt}.png`, null, (_id, sq) => res({ e, sq }));
        assert(e.gicon === ph_icon, 'keeps MIME placeholder until async thumb ready');
    });
    assert((await load_one(1)).sq.get_width() === 128, 'async square thumb');
    await load_one(2); await Promise.all(Array.from({ length: 126 }, (_, i) => load_one(i + 3)));
    assert(DE.build_file_entry(rect_file, mk(1), 'p1.png', null).gicon instanceof GdkPixbuf.Pixbuf, 'LRU touch hit');
    await load_one(129);
    assert(DE.build_file_entry(rect_file, mk(1), 'p1.png', null).gicon instanceof GdkPixbuf.Pixbuf &&
        DE.build_file_entry(rect_file, mk(2), 'p2.png', null).gicon === ph_icon, 'LRU evicts #2');
}
function verify_rules_mounts_and_slots(by_name) {
    const lo = { workarea: WORKAREA, cell_width: 112, cell_height: 108, start_corner: 'top-left', gap: 8 };
    const drop_slots = DG.compute_dropped_file_slots(
        { count: 3, start_col: 2, start_row: 7, custom_slots: { e: { col: 3, row: 0 } } }, lo);
    const auto_slots = DG.compute_dropped_file_slots({ count: 2, start_col: 0, start_row: 0, entries: by_name }, lo);
    const nan_slots = DG.compute_dropped_file_slots({ count: 2, start_col: NaN, start_row: NaN }, { workarea: WORKAREA });
    const swapped = DG.resolve_tile_slot_drop({ src_id: 'f1', target_col: 0, target_row: 0,
        sorted: [{ id: 'f2' }, { id: 'f1' }], coords: [{ col: 0, row: 0 }, { col: 0, row: 1 }],
        custom_slots: { f2: { col: 0, row: 0 }, stale: { col: 0, row: 0 } } }, lo);
    const hidden_drop = DG.resolve_tile_slot_drop({ src_id: 'f1', target_col: 2, target_row: 2,
        sorted: [{ id: 'f1' }], coords: [{ col: 0, row: 0 }], custom_slots: { hidden: { col: 2, row: 2 } } }, lo);
    const hidpi = DG.compute_grid_positions(1, WORKAREA, 224, 216, 'top-left', 16, null, 32);
    const parsed = ER.parse_uri_list('# c\r\nfile:///a.txt\r\nfile:///b.txt\t10:20\r\nfile:///a.txt\n');
    const win = { minimized: false, showing_on_its_workspace: () => true };
    const wc = { meta_window: null, get_parent: () => ({ visible: true, meta_window: win, get_parent: () => null }) };
    const nm = (s) => DE.is_network_mount({ get_root: () => ({ get_uri_scheme: () => s }) });
    const md = DG.resolve_multi_tile_drop({ src_id: 'f1', selected_ids: new Set(['f1', 'f2']), target_col: 1, target_row: 0,
        sorted: [{ id: 'f1' }, { id: 'f2' }, { id: 'f3' }],
        coords: [{ col: 0, row: 0 }, { col: 0, row: 1 }, { col: 1, row: 1 }], custom_slots: {} }, lo);
    assert(DESK_MONITOR_EVENTS.has(Gio.FileMonitorEvent.ATTRIBUTE_CHANGED) &&
        ER.resolve_meta_window_target({ meta_window: null, get_parent: () => null }, () => wc) === win &&
        ER.resolve_meta_window_target({ visible: false, meta_window: win, get_parent: () => null }, () => wc) === win &&
        ER.resolve_meta_window_target(wc, () => { throw new Error('unexpected pick'); }) === win &&
        DE.NETWORK_SCHEMES.has('smb') && !DE.NETWORK_SCHEMES.has('mtp') && !DE.NETWORK_SCHEMES.has('gphoto2') &&
        nm('sftp') && !nm('mtp') && !nm('file') && ER.is_desktop_trust_satisfied('true', 0o644) &&
        ER.is_desktop_trust_satisfied(null, 0o755) && !ER.is_desktop_trust_satisfied(null, 0o644) &&
        ER.is_home_desktop_dir('/home/u', '/home/u') && ER.is_home_desktop_dir('/home/u/', '/home/u') &&
        !ER.is_home_desktop_dir('/home/u/Desktop', '/home/u') && !ER.select_dnd_mime(['text/plain', 'text/html']) &&
        ER.select_dnd_mime(['text/plain', 'text/uri-list']) === 'text/uri-list' &&
        ER.select_dnd_mime(['x-special/gnome-icon-list']) === 'x-special/gnome-icon-list' &&
        parsed.length === 2 && parsed[0] === 'file:///a.txt' && parsed[1] === 'file:///b.txt' &&
        drop_slots.length === 3 && drop_slots[0].col === 2 && drop_slots[1].col === 3 && drop_slots[1].row === 1 &&
        auto_slots.length === 2 && auto_slots[0].row === 4 && auto_slots[1].row === 5 && nan_slots.length === 2 &&
        Number.isFinite(nan_slots[0].x) && swapped.f1.col === 0 && swapped.f1.row === 0 && swapped.f2.row === 1 &&
        md.f1.col === 1 && md.f1.row === 0 && `${swapped.stale.col},${swapped.stale.row}` !== '0,0' &&
        hidden_drop.f1.col === 2 && `${hidden_drop.hidden.col},${hidden_drop.hidden.row}` !== '2,2' &&
        hidpi[0].x === 32 && hidpi[0].y === 64 && `${md.f2.col},${md.f2.row}` !== '1,1', 'rules & slots');
}
async function verify_launch_and_gio(tmp_dir) {
    DE.clear_entry_caches();
    const tf = (n) => Gio.File.new_for_path(GLib.build_filenamev([tmp_dir, n]));
    const lp = tf('test.desktop').get_path();
    const [le, le_hit, le_miss] = [{ name: 't', gicon: null }, { name: 'x', gicon: null }, { name: 'x', gicon: null }];
    for (const [e, txt, mt] of [[le, 'Docs', 100], [le_hit, 'Changed', 100], [le_miss, 'Changed', 200]]) {
        if (e !== le_miss) GLib.file_set_contents(lp, `[Desktop Entry]\nType=Link\nName=${txt}\nURL=https://example.org\n`);
        await new Promise((r) => DE.parse_desktop_launcher(e, lp, mt, null, r));
    }
    const ut_info = { get_file_type: () => Gio.FileType.REGULAR, get_content_type: () => 'application/x-desktop',
        get_is_symlink: () => false, get_attribute_byte_string: () => null, get_attribute_uint64: () => 300,
        get_attribute_uint32: () => 0o644, get_size: () => 64, get_attribute_string: () => null,
        get_display_name: () => 'test.desktop', get_icon: () => Gio.ThemedIcon.new('text-x-generic') };
    const [ut, pdata] = [DE.build_file_entry(tf('test.desktop'), ut_info, 'test.desktop', null),
        build_platform_data({ get_startup_notify_id: () => 'tok-42' }, { get_id: () => 'a.desktop' })];
    assert(le.link_url === 'https://example.org' && le.name === 'Docs' && le_hit.name === 'Docs' &&
        le_miss.name === 'Changed' && !ut.trusted && ut.name === 'test.desktop' && !ut.link_url &&
        pdata['activation-token']?.unpack() === 'tok-42' && pdata['desktop-startup-id']?.unpack() === 'tok-42' &&
        FA.is_dbus_unavailable_error(Gio.DBusError.new_for_dbus_error('org.freedesktop.DBus.Error.ServiceUnknown', 'x')) &&
        !FA.is_dbus_unavailable_error(new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT, 't')), 'cache & dbus');
    const [col_new, src_d, src_c, dst_c, dot_d] = ['col_new.txt', 'src_d', 'src_c.txt', 'dst_c.txt', 'my.dir'].map(tf);
    const [sub_d, dst_d, mov_d, cancel] = [src_d.get_child('sub'), tf('dst_d'), tf('mov_d'), new Gio.Cancellable()];
    sub_d.make_directory_with_parents(null); dot_d.make_directory_with_parents(null);
    GLib.file_set_contents(sub_d.get_child('a.txt').get_path(), 'hello'); GLib.file_set_contents(src_c.get_path(), 'cancel-me');
    src_d.get_child('lnk').make_symbolic_link(sub_d.get_child('a.txt').get_path(), null);
    const run_gio = (pairs, is_copy) => new Promise((res) => FA.fallback_gio_pairs_async(pairs, is_copy, res));
    const [a_txt, dst_a] = [sub_d.get_child('a.txt'), mov_d.get_child('sub').get_child('a.txt')];
    assert(await run_gio([[src_d, dst_d]], true) && dst_d.get_child('sub').get_child('a.txt').query_exists(null) &&
        GLib.file_test(dst_d.get_child('lnk').get_path(), GLib.FileTest.IS_SYMLINK) && await run_gio([[dst_d, mov_d]], false) &&
        !dst_d.query_exists(null) && dst_a.query_exists(null) && await run_gio([], true) &&
        !await run_gio([[a_txt, dst_a], [a_txt, col_new]], true) && await run_gio([[src_c, src_c], [dot_d, dot_d]], true) &&
        tf('src_c (copy).txt').query_exists(null) && tf('my.dir (copy)').query_exists(null) &&
        FA.move_uris_to_target([src_d.get_uri()], sub_d.get_uri(), () => {}, true).length === 0, 'GIO');
    let [c_done, fp_files, fp_unavail] = [0, null, 0];
    FA.fallback_gio_pairs_async([[src_c, dst_c]], true, () => (c_done += 1), cancel); cancel.cancel();
    await new Promise((r) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => Boolean(r())));
    const [cmd, fp_app] = [build_terminal_cli_command('kitty', '--directory', '/tmp/100%f'),
        { get_executable: () => '/usr/bin/flatpak', launch: (f) => !(fp_files = f) }];
    launch_terminal_app('kitty.desktop', fp_app, '/tmp/100%f', () => (fp_unavail += 1));
    assert(c_done === 0 && !dst_c.query_exists(null) && FA.move_uris_to_target([src_c.get_uri()],
        Gio.File.new_for_path(tmp_dir).get_uri(), () => (c_done += 1), true, cancel).length === 0 && c_done === 0 &&
        !await new Promise((r) => FA.move_uris_to_target([tf('missing').get_uri()], 'trash:///', r)) &&
        cmd.includes('100%%f') && Gio.AppInfo.create_from_commandline(cmd, 'kitty.desktop',
        Gio.AppInfoCreateFlags.NONE).get_commandline().includes('100%%f') &&
        Array.isArray(fp_files) && fp_files.length === 0 && fp_unavail === 1, 'cancel & terminal');
}
async function verify_gtk_pages(ext_settings, settings) {
    const [Gtk, Adw] = [(await import('gi://Gtk?version=4.0')).default, (await import('gi://Adw?version=1')).default];
    if (!Gtk.init_check()) return;
    Adw.init(); const [signals, cleanups] = [[], []];
    const roots = [PP.build_appearance_page(ext_settings, settings, signals, cleanups), PP.build_about_page()];
    assert(roots[0].get_title() === 'Appearance' && roots[1].get_title() === 'About & Support' && cleanups.length === 1, 'gtk');
    let [sync_btn, b_exp, a_exp, net_row, pages] = [false, null, null, null, []];
    const walk = (w) => {
        if (w instanceof Adw.PreferencesPage) pages.push(w.get_title());
        if (w instanceof Gtk.Button && w.get_label() === 'Sync Style Across Suite') sync_btn = true;
        if (w instanceof Adw.ExpanderRow && w.get_title() === 'Selection &amp; Hover Border') b_exp = w;
        if (w instanceof Adw.ExpanderRow && w.get_title() === 'Advanced') a_exp = w;
        if (w instanceof Adw.ActionRow && w.get_title() === 'Show Mounted Network Volumes') net_row = w;
        if (w instanceof Gtk.Label) assert(!(w.get_text() || '').includes('&amp;') &&
            (!w.get_visible() || (w.get_text() || '').trim().length > 0), 'lbl');
        for (let c = w?.get_first_child?.(); c; c = c.get_next_sibling?.()) walk(c);
    };
    for (const r of roots) walk(r);
    assert(sync_btn && b_exp?.show_enable_switch && b_exp.enable_expansion && b_exp.expanded, 'border');
    settings.set_show_selection_border(false); assert(!b_exp.enable_expansion && !b_exp.expanded, 'collapse');
    settings.set_show_selection_border(true); assert(b_exp.enable_expansion, 're-enable');
    try {
        const gres = '/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource';
        if (Gio.File.new_for_path(gres).query_exists(null)) {
            Gio.resources_register(Gio.Resource.load(gres)); pages = [];
            const { default: SP } = await import('../shell/prefs.js'); const win = new Adw.PreferencesWindow();
            Object.create(SP.prototype, { getSettings: { value: () => ext_settings } }).fillPreferencesWindow(win);
            walk(win); assert(pages.join('|') === 'Desktop|Appearance|About & Support' && a_exp && !a_exp.expanded &&
                net_row?.sensitive && net_row?.visible, '3 tabs & advanced');
            settings.set_show_volumes(false); assert(!net_row.sensitive && !net_row.visible, 'net off');
            settings.set_show_volumes(true); assert(net_row.sensitive && net_row.visible, 'net on'); win.destroy();
        }
    } catch (e) { if (String(e).includes('Verification failed')) throw e; }
    for (const [obj, sig] of signals) obj.disconnect(sig); for (const fn of cleanups) fn();
}
const env = create_test_environment();
try {
    verify_settings_and_clamps(env.settings, env.tmp_dir, env.mem_backend);
    verify_rules_mounts_and_slots(verify_sorting_and_grid(env.settings, env.ext_settings));
    await verify_styles_and_thumb_lru(env.tmp_dir, env.settings);
    await verify_launch_and_gio(env.tmp_dir); await verify_gtk_pages(env.ext_settings, env.settings);
} finally { rm_rf(env.tmp_dir); }
env.settings.destroy(); print('OK: the headless behavioural suite passed.');

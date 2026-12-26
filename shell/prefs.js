// SPDX-License-Identifier: GPL-3.0-or-later
// Three-tab GTK4 / Libadwaita preferences UI for Desk desktop items, layout, and appearance.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {
    ARRANGE_ORDERS, ExtensionSettings, ICON_SIZES, START_CORNERS,
} from '../core/ui/settings/gsettings.js';
import {
    bind_settings_keys, build_about_page, build_appearance_page, make_combo_row, make_switch_row,
} from './ui/settings/prefs_pages.js';

const DESKTOP_SPECIAL_ROWS = Object.freeze([
    ['show-home', 'show_home', 'Show Personal Home Folder', 'Display your home directory on the desktop'],
    ['show-trash', 'show_trash', 'Show Trash Icon', 'Display Trash with live empty/full icon state'],
    ['show-volumes', 'show_volumes', 'Show External &amp; Removable Drives', 'Display mounted USB drives and external volumes'],
    ['show-network-volumes', 'show_network_volumes', 'Show Mounted Network Volumes',
        'Display remote SFTP, SMB, NFS, and WebDAV mounts'],
]);

const DESKTOP_BEHAVIOR_ROWS = Object.freeze([
    ['single-click-open', 'single_click_open', 'Single-Click to Open Items',
        'Open items on single click instead of double click'],
    ['multi-monitor', 'multi_monitor', 'Show Desktop Icons on All Monitors',
        'Display the icon grid across all connected monitors'],
]);

const DESKTOP_ADVANCED_ROWS = Object.freeze([
    ['show-hidden-files', 'show_hidden_files', 'Show Hidden Files (.dotfiles)',
        'Include hidden files and folders starting with a dot'],
    ['show-link-emblem', 'show_link_emblem', 'Show Symbolic Link Emblem',
        'Display a link badge on symbolic links'],
    ['sort-special-folders', 'sort_special_folders', 'Sort Special Folders Alongside Files',
        'Mix Home, Trash, and Drives with regular files'],
]);

function add_bound_switches(specs, settings, bindings, add_fn, on_after = null) {
    const rows = new Map();
    for (const [key, prop, title, subtitle] of specs) {
        const [row, sw] = make_switch_row(title, subtitle, settings[prop](), (v) => {
            settings[`set_${prop}`](v);
            on_after?.(key, v);
        });
        add_fn(row);
        bindings.push([key, sw, () => settings[prop]()]);
        rows.set(key, row);
    }
    return rows;
}

function build_layout_group(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Layout &amp; Sorting',
        description: 'Control icon size, grid corner, and sort order',
    });
    const size_labels = ['Tiny (32 px)', 'Small (36 px)', 'Standard (48 px — Default)', 'Large (64 px)'];
    const sz_combo = make_combo_row(
        'Desktop Icon Size', 'Icon dimensions and grid spacing',
        size_labels, Math.max(0, ICON_SIZES.indexOf(settings.icon_size())),
        (idx) => { if (idx >= 0 && idx < ICON_SIZES.length) settings.set_icon_size(ICON_SIZES[idx]); },
    );
    const corner_labels = ['Top Left (Default)', 'Top Right', 'Bottom Left', 'Bottom Right'];
    const cr_combo = make_combo_row(
        'Grid Starting Corner', 'Corner where icon columns begin',
        corner_labels, Math.max(0, START_CORNERS.indexOf(settings.start_corner())),
        (idx) => { if (idx >= 0 && idx < START_CORNERS.length) settings.set_start_corner(START_CORNERS[idx]); },
    );
    const order_labels = [
        'Name (A -> Z — Default)',
        'Descending Name (Z -> A)',
        'Modified Time (Newest First)',
        'Kind / File Type',
        'File Size (Largest First)',
    ];
    const ord_combo = make_combo_row(
        'Arrange Desktop Icons By', 'Right-click the desktop to switch anytime',
        order_labels, Math.max(0, ARRANGE_ORDERS.indexOf(settings.arrange_order())),
        (idx) => { if (idx >= 0 && idx < ARRANGE_ORDERS.length) settings.set_arrange_order(ARRANGE_ORDERS[idx]); },
    );
    for (const row of [sz_combo, cr_combo, ord_combo]) group.add(row);
    return { group, sz_combo, cr_combo, ord_combo };
}

function build_reset_group(settings) {
    const group = new Adw.PreferencesGroup();
    const row = new Adw.ActionRow({
        title: 'Reset to Defaults',
        subtitle: 'Restore default desktop items, layout, sorting, and appearance settings',
    });
    const btn = new Gtk.Button({
        label: 'Reset Defaults', valign: Gtk.Align.CENTER, css_classes: ['destructive-action', 'pill'],
    });
    btn.connect('clicked', () => settings.reset_defaults());
    row.add_suffix(btn);
    row.activatable_widget = btn;
    group.add(row);
    return group;
}

function build_desktop_page(ext_settings, settings, signals) {
    const page = new Adw.PreferencesPage({ title: 'Desktop', icon_name: 'user-desktop-symbolic' });
    const bindings = [];

    const spec_group = new Adw.PreferencesGroup({
        title: 'Special Folders &amp; Drives',
        description: 'Choose which system shortcuts and drives appear on the desktop',
    });
    let net_row = null;
    const sync_network_row = () => {
        if (!net_row) return;
        const enabled = settings.show_volumes();
        net_row.sensitive = enabled;
        net_row.visible = enabled;
    };
    const spec_rows = add_bound_switches(
        DESKTOP_SPECIAL_ROWS, settings, bindings,
        (r) => spec_group.add(r),
        (key) => { if (key === 'show-volumes') sync_network_row(); },
    );
    net_row = spec_rows.get('show-network-volumes');
    sync_network_row();
    page.add(spec_group);

    const layout = build_layout_group(settings);
    page.add(layout.group);

    const behavior_group = new Adw.PreferencesGroup({
        title: 'Behavior',
        description: 'Configure click policy, multi-monitor rendering, and advanced options',
    });
    add_bound_switches(DESKTOP_BEHAVIOR_ROWS, settings, bindings, (r) => behavior_group.add(r));
    const adv_expander = new Adw.ExpanderRow({
        title: 'Advanced',
        subtitle: 'Hidden files, symlink badges, and special folder sorting',
        expanded: false,
    });
    add_bound_switches(DESKTOP_ADVANCED_ROWS, settings, bindings, (r) => adv_expander.add_row(r));
    behavior_group.add(adv_expander);
    page.add(behavior_group);

    page.add(build_reset_group(settings));

    bind_settings_keys(
        ext_settings,
        [...bindings.map(([k]) => k), 'icon-size', 'start-corner', 'arrange-order'],
        () => {
            for (const [, sw, getter] of bindings) {
                const next = getter();
                if (sw.active !== next) sw.active = next;
            }
            sync_network_row();
            const s_idx = Math.max(0, ICON_SIZES.indexOf(settings.icon_size()));
            if (layout.sz_combo.selected !== s_idx) layout.sz_combo.selected = s_idx;
            const c_idx = Math.max(0, START_CORNERS.indexOf(settings.start_corner()));
            if (layout.cr_combo.selected !== c_idx) layout.cr_combo.selected = c_idx;
            const o_idx = Math.max(0, ARRANGE_ORDERS.indexOf(settings.arrange_order()));
            if (layout.ord_combo.selected !== o_idx) layout.ord_combo.selected = o_idx;
        },
        signals,
    );
    return page;
}

export default class DeskPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const ext_settings = this.getSettings();
        const settings = new ExtensionSettings(ext_settings);
        const signals = [];
        const cleanups = [];
        window.set_default_size(760, 680);
        window.add(build_desktop_page(ext_settings, settings, signals));
        window.add(build_appearance_page(ext_settings, settings, signals, cleanups));
        window.add(build_about_page(this.metadata?.['version-name']));
        const cleanup = () => {
            for (const [obj, sig] of signals) obj.disconnect(sig);
            signals.length = 0;
            for (const fn of cleanups) fn();
            cleanups.length = 0;
            settings.destroy();
        };
        window.connect('close-request', () => {
            cleanup();
            return false;
        });
        window.connect('destroy', cleanup);
    }
}

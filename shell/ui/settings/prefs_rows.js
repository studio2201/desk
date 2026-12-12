// SPDX-License-Identifier: GPL-3.0-or-later
// Reusable Libadwaita preference row builders shared by the Seabed preference pages.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

export function make_switch_row(title, subtitle, active, on_toggle) {
    const row = new Adw.ActionRow({ title, subtitle });
    const sw = new Gtk.Switch({ active: Boolean(active), valign: Gtk.Align.CENTER });
    sw.connect('notify::active', () => on_toggle(sw.active));
    row.add_suffix(sw);
    row.activatable_widget = sw;
    return [row, sw];
}

export function make_spin_row(title, subtitle, value, min, max, step, on_change) {
    const row = new Adw.ActionRow({ title, subtitle });
    const spin = Gtk.SpinButton.new_with_range(min, max, step);
    spin.set_value(value);
    spin.set_valign(Gtk.Align.CENTER);
    spin.connect('value-changed', () => on_change(spin.get_value_as_int()));
    row.add_suffix(spin);
    row.activatable_widget = spin;
    return [row, spin];
}

export function make_combo_row(title, subtitle, items, active_idx, on_change) {
    const safe_idx = active_idx >= 0 && active_idx < items.length ? active_idx : 0;
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(items),
        selected: safe_idx,
    });
    row.connect('notify::selected', () => on_change(row.selected));
    return [row, row];
}

export function bind_settings_keys(ext_settings, keys, sync_fn, signals) {
    for (const k of keys) {
        if (ext_settings.settings_schema?.has_key(k)) {
            signals.push([ext_settings, ext_settings.connect(`changed::${k}`, sync_fn)]);
        }
    }
}

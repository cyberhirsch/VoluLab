/**
 * The right-click menu.
 *
 * One implementation for the whole app rather than a component per surface:
 * a menu is opened by handing it a position and a list of items, so whatever
 * is under the pointer decides what it offers. Panes contribute their own
 * actions, and anything that wants more adds to the list.
 *
 * Built against a supplied document so a detached window gets its menu in its
 * own document rather than in the opener's, where it would be invisible.
 */

export interface MenuItem {
    label: string;
    action: () => void;
    /** shown greyed and not clickable */
    disabled?: boolean;
    /** short right-aligned hint - a shortcut, a value, a unit */
    hint?: string;
}

export type MenuEntry = MenuItem | 'separator';

/**
 * Contribute items to the menu the surrounding pane is about to open.
 *
 * Content sits inside a pane, and a right-click on it should still offer what
 * the pane offers - splitting, detaching, closing. So content adds to the
 * event on its way up rather than opening a menu of its own and stopping it,
 * which would trade the pane's items for its own.
 */
export const contributeMenuItems = (e: MouseEvent, entries: MenuEntry[]) => {
    const carrier = e as MouseEvent & { paneMenuItems?: MenuEntry[] };
    carrier.paneMenuItems = [...(carrier.paneMenuItems ?? []), ...entries];
};

/** What content contributed to this event, if anything. */
export const contributedMenuItems = (e: MouseEvent): MenuEntry[] => {
    return (e as MouseEvent & { paneMenuItems?: MenuEntry[] }).paneMenuItems ?? [];
};

let open: { el: HTMLElement, dispose: () => void } | null = null;

/** Close whatever menu is showing. Safe to call when none is. */
export const closeContextMenu = () => {
    open?.dispose();
    open = null;
};

/**
 * Whether a label answers what was typed: a word of it starts with the text
 * ("m" finds merge and motion blur, "bl" motion blur), or, from three
 * letters on, the text is anywhere in it.
 */
const matches = (label: string, query: string) => {
    const l = label.toLowerCase();
    if (l.split(/[\s/]+/).some(word => word.startsWith(query)) || l.startsWith(query)) return true;
    return query.length >= 3 && l.includes(query);
};

/**
 * Show a menu at viewport coordinates within `doc`.
 *
 * Entries are flat - no submenus. A menu deep enough to need them is a sign
 * the surface underneath wants a panel instead.
 *
 * Typing while it is open narrows it: the items whose label answers the
 * typed text stay (see `matches`), Backspace widens it again, the arrow keys
 * move the highlight and Enter runs the highlighted item.
 */
export const showContextMenu = (doc: Document, x: number, y: number, entries: MenuEntry[]) => {
    closeContextMenu();

    const usable = entries.filter(e => e === 'separator' || !!e);
    if (!usable.length) return;

    const el = doc.createElement('div');
    el.className = 'ctx-menu';

    // what has been typed, shown at the top while there is any
    const filterLine = doc.createElement('div');
    filterLine.className = 'ctx-menu-filter';
    filterLine.hidden = true;
    el.appendChild(filterLine);

    const rows: { el: HTMLElement, entry: MenuItem | null }[] = [];

    usable.forEach((entry) => {
        if (entry === 'separator') {
            const sep = doc.createElement('div');
            sep.className = 'ctx-menu-separator';
            el.appendChild(sep);
            rows.push({ el: sep, entry: null });
            return;
        }

        const item = doc.createElement('button');
        item.className = 'ctx-menu-item';
        item.type = 'button';
        if (entry.disabled) item.classList.add('ctx-menu-disabled');

        const label = doc.createElement('span');
        label.className = 'ctx-menu-label';
        label.textContent = entry.label;
        item.appendChild(label);

        if (entry.hint) {
            const hint = doc.createElement('span');
            hint.className = 'ctx-menu-hint';
            hint.textContent = entry.hint;
            item.appendChild(hint);
        }

        if (!entry.disabled) {
            item.addEventListener('click', (e) => {
                e.stopPropagation();
                closeContextMenu();
                entry.action();
            });
        }

        el.appendChild(item);
        rows.push({ el: item, entry });
    });

    const empty = doc.createElement('div');
    empty.className = 'ctx-menu-empty';
    empty.textContent = '-';
    empty.hidden = true;
    el.appendChild(empty);

    doc.body.appendChild(el);

    // place it, then pull it back inside the window if it would hang off the
    // right or bottom edge. Measured after insertion because the size depends
    // on the longest label.
    const rect = el.getBoundingClientRect();
    const maxX = doc.documentElement.clientWidth - rect.width - 2;
    const maxY = doc.documentElement.clientHeight - rect.height - 2;
    el.style.left = `${Math.max(2, Math.min(x, maxX))}px`;
    el.style.top = `${Math.max(2, Math.min(y, maxY))}px`;

    const onPointerDown = (e: Event) => {
        if (!el.contains(e.target as Node)) closeContextMenu();
    };
    let query = '';
    let current = -1;
    const shown = () => rows.filter(r => r.entry && !r.el.hidden && !r.entry.disabled);
    const highlight = (index: number) => {
        const list = shown();
        rows.forEach(r => r.el.classList.remove('ctx-menu-current'));
        current = list.length ? (index + list.length) % list.length : -1;
        if (current >= 0) {
            list[current].el.classList.add('ctx-menu-current');
            list[current].el.scrollIntoView({ block: 'nearest' });
        }
    };
    const applyFilter = () => {
        filterLine.hidden = !query;
        filterLine.textContent = query;
        rows.forEach((r) => {
            // separators only make sense around the full list
            r.el.hidden = r.entry ? !!query && !matches(r.entry.label, query) : !!query;
        });
        empty.hidden = !query || rows.some(r => r.entry && !r.el.hidden);
        highlight(query ? 0 : -1);
    };

    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
            closeContextMenu();
            return;
        }
        let handled = true;
        if (e.key === 'Backspace') {
            query = query.slice(0, -1);
            applyFilter();
        } else if (e.key === 'ArrowDown') {
            highlight(current + 1);
        } else if (e.key === 'ArrowUp') {
            highlight(current < 0 ? -1 : current - 1);
        } else if (e.key === 'Enter') {
            const target = shown()[current];
            if (target?.entry) {
                closeContextMenu();
                target.entry.action();
            }
        } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            query += e.key.toLowerCase();
            applyFilter();
        } else {
            handled = false;
        }
        // typed into the menu, not into the app's shortcuts underneath
        if (handled) {
            e.preventDefault();
            e.stopPropagation();
        }
    };

    // capture phase: a surface that stops propagation on its own pointerdown
    // (most of the panels do) must not be able to keep the menu open
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('wheel', closeContextMenu, true);
    doc.defaultView?.addEventListener('keydown', onKeyDown, true);
    doc.defaultView?.addEventListener('blur', closeContextMenu);

    open = {
        el,
        dispose: () => {
            doc.removeEventListener('pointerdown', onPointerDown, true);
            doc.removeEventListener('wheel', closeContextMenu, true);
            doc.defaultView?.removeEventListener('keydown', onKeyDown, true);
            doc.defaultView?.removeEventListener('blur', closeContextMenu);
            el.remove();
        }
    };
};

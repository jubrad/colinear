import { Box, Text, useInput } from 'ink';
import { theme } from '../theme.js';
import { useColinear, useViewSize } from './context.js';
import { Popup } from './Popup.js';

/**
 * A key that opens a menu of keys, the way Helix's space mode works: `r` in
 * :reviews or :prs shows what can follow it — `l` review here and send it to
 * the agent that wrote the PR, `r` review to post, `h` the history — and the
 * next key picks one. Views were running out of single letters, and a verb
 * with three ways to do it read better as one key and a short list than as
 * three unrelated letters.
 *
 * The menu owns the keyboard while it is open: the view's own useInput must
 * be inactive (pass `menu` into its isActive) and global keys captured. Any
 * key not in the menu closes it, as esc does — Helix's behaviour, and the one
 * that never leaves you stuck in a mode you did not mean to enter.
 */

export interface MenuItem {
  key: string;
  label: string;
  /** why it cannot run here; shown dimmed, and the key says this instead of running */
  disabled?: string;
  run: () => void;
}

export interface KeyMenuDef {
  /** the key that opened it, shown in the title: `r` */
  key: string;
  title: string;
  items: MenuItem[];
}

/** How a key reads in the menu: the space bar by name, anything else as typed. */
const keyName = (key: string) => (key === ' ' ? 'space' : key);

/** The rows a menu takes: its title, a row per item, and its frame. */
export const menuHeight = (menu: KeyMenuDef) => menu.items.length + 1 + 2;

/**
 * The open menu, drawn in the bottom-right corner over the view. Render it
 * last (Popup's rule). `onClose` runs before an item does, so an item that
 * opens a confirm or another popup lands on a view with no menu left over.
 */
export function KeyMenu(props: { menu: KeyMenuDef; onClose: () => void }) {
  const { menu, onClose } = props;
  const ctx = useColinear();
  const view = useViewSize();
  useInput((input, key) => {
    const item = !key.escape && menu.items.find((i) => i.key === input);
    onClose();
    if (!item) return;
    if (item.disabled) return ctx.toast(item.disabled, 'info');
    item.run();
  });
  const keyWidth = Math.max(...menu.items.map((i) => keyName(i.key).length));
  const labelWidth = Math.max(...menu.items.map((i) => i.label.length + keyWidth + 2), menu.title.length + menu.key.length + 3);
  const width = Math.min(view.width, labelWidth + 4);
  const height = menuHeight(menu);
  return (
    <Popup width={width} height={height} top={Math.max(0, view.height - height)} left={Math.max(0, view.width - width)}>
      <Text bold color={theme.header} wrap="truncate">
        {menu.key} <Text dimColor>·</Text> {menu.title}
      </Text>
      {menu.items.map((i) => (
        <Box key={i.key}>
          <Text bold color={i.disabled ? theme.dim : theme.key}>
            {keyName(i.key).padEnd(keyWidth)}
          </Text>
          <Text dimColor={Boolean(i.disabled)} wrap="truncate">
            {'  '}
            {i.label}
          </Text>
        </Box>
      ))}
    </Popup>
  );
}

import { useId } from 'react';
import { useT } from '../../lib/i18n.js';
import { modLabel } from '../../lib/shortcuts.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../kit/dialog.js';

export interface ShortcutsDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly singleKeys: boolean;
  readonly onSingleKeysChange: (enabled: boolean) => void;
  /** Batch 6 (D8): ⌘\ collapses the sidebar — listed only where it can (wider than 1100px). */
  readonly sidebarToggle?: boolean;
}

/**
 * components/shell/ShortcutsDialog (console redesign batch 1b): the console's keyboard shortcuts
 * (`lib/shortcuts`), from the user menu's 快捷键 or the 「?」 key — and the switch that turns the
 * single-key ones off (WCAG 2.1.4), kept in this browser.
 */
export function ShortcutsDialog({
  open,
  onOpenChange,
  singleKeys,
  onSingleKeysChange,
  sidebarToggle = false,
}: ShortcutsDialogProps) {
  const t = useT();
  const switchId = useId();
  const mod = modLabel();
  const rows: readonly { keys: readonly string[]; what: string; single?: boolean }[] = [
    {
      keys: [mod, 'K'],
      what: t('打开命令面板：去任意页面、切换工作区', 'Open the command palette'),
    },
    ...(sidebarToggle
      ? [{ keys: [mod, '\\'], what: t('收起或展开侧栏', 'Collapse or expand the sidebar') }]
      : []),
    { keys: ['N'], what: t('新对话', 'New chat'), single: true },
    { keys: ['?'], what: t('查看快捷键', 'Show keyboard shortcuts'), single: true },
    { keys: ['Enter'], what: t('在对话里发送消息', 'Send a message in a chat') },
    { keys: ['Shift', 'Enter'], what: t('在对话里换行', 'New line in a chat') },
    { keys: ['Esc'], what: t('关闭弹出的面板或对话框', 'Close a panel or dialog') },
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="shortcuts-dialog">
        <DialogHeader>
          <DialogTitle>{t('快捷键', 'Keyboard shortcuts')}</DialogTitle>
          <DialogDescription>
            {t(
              '单键快捷键只在没有输入框获得焦点时生效。',
              'Single-key shortcuts work only while no text field has focus.',
            )}
          </DialogDescription>
        </DialogHeader>
        <dl className="shortcut-list">
          {rows.map((row) => (
            <div
              key={row.keys.join('+')}
              className="shortcut-row"
              data-off={row.single && !singleKeys ? 'true' : undefined}
            >
              <dt className="shortcut-keys">
                {row.keys.map((key, index) => (
                  <span key={key}>
                    {index > 0 ? <span aria-hidden="true"> + </span> : null}
                    <kbd className="kbd">{key}</kbd>
                  </span>
                ))}
              </dt>
              <dd className="shortcut-what">
                {row.what}
                {row.single && !singleKeys ? (
                  <span className="shortcut-off">{t('（已关闭）', ' (off)')}</span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
        <div className="shortcut-switch">
          <input
            id={switchId}
            type="checkbox"
            checked={singleKeys}
            onChange={(event) => onSingleKeysChange(event.target.checked)}
          />
          <label htmlFor={switchId}>
            {t('启用单键快捷键（N、?）', 'Use single-key shortcuts (N, ?)')}
          </label>
        </div>
      </DialogContent>
    </Dialog>
  );
}

import { useCanOpen } from '../../hooks/useCanOpen.js';
import { useT } from '../../lib/i18n.js';
import { hrefs, navigate } from '../../lib/router.js';
import { Tabs } from '../kit/tabs.js';

export type TasksSection = 'tasks' | 'triggers';

/**
 * components/triggers/TasksTabs (S11 TR2b, C-006; docs/console/backend-requests.md 7.2): 任务's
 * two sections — the Tasks delegated to Workers, and 定时任务, the scheduled tasks that start a
 * goal at their times. 定时任务 is a tab of 任务 rather than a nav item of its own (the sidebar
 * has no room left at 1440×900, `e2e/00-gates/nav-fold.spec.ts`). Shown only to a reader who may
 * open 定时任务 (an auditor may not list them); for anyone else 任务 stays as it was.
 */
export function TasksTabs({ value }: { readonly value: TasksSection }) {
  const t = useT();
  const canOpen = useCanOpen();
  if (canOpen(hrefs.triggers()) !== true) return null;
  return (
    <Tabs<TasksSection>
      variant="page"
      ariaLabel={t('任务', 'Tasks')}
      value={value}
      onChange={(next) => navigate(next === 'tasks' ? hrefs.tasks() : hrefs.triggers())}
      options={[
        { value: 'tasks', label: t('任务', 'Tasks'), testId: 'tasks-tab-tasks' },
        { value: 'triggers', label: t('定时任务', 'Scheduled'), testId: 'tasks-tab-triggers' },
      ]}
    />
  );
}

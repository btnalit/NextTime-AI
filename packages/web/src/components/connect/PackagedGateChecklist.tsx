import {
  type PackagedGateFile,
  packagedGateDeployment,
  packagedGateIdProblem,
} from '@nexttime/shared';
import { normalizeGateIdInput } from '../../lib/gate-input.js';
import { sentenceGap, useT } from '../../lib/i18n.js';
import { CopyButton } from '../kit/copy-button.js';
import { Notice } from '../ui/Notice.js';

export interface PackagedGateChecklistProps {
  readonly kind: 'ssh' | 'cli';
  /** The `GATE_ID` the reader intends to use — interpolated into the files and commands so what
   *  they copy matches what the launcher then waits for. Empty, or an id that cannot name a new
   *  packaged gate → the `<gate-id>` placeholder. */
  readonly gateId?: string;
  /** The field that id is typed in, shown above the steps it fills. */
  readonly children?: React.ReactNode;
  readonly testId?: string;
}

/** One block to copy: what it is and where it goes, then the text. Commands wrap; a file keeps its
 *  lines, so it scrolls sideways and takes the keyboard focus to do it. No copy button while the
 *  text still holds the `<system>` placeholder: a shell reads it as a redirection, and the rest of
 *  the commands, run as root, would make directories of that name. */
function CopyBlock({
  caption,
  label,
  value,
  form,
  placeholder,
  testId,
}: {
  readonly caption: React.ReactNode;
  readonly label: string;
  readonly value: string;
  readonly form: 'commands' | 'file';
  readonly placeholder: boolean;
  readonly testId: string;
}) {
  return (
    <div className="stack-s">
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
        <span className="wrap-anywhere">{caption}</span>
        {placeholder ? null : <CopyButton value={value} label={label} />}
      </div>
      {form === 'commands' ? (
        <pre className="code-block pre-wrap" data-testid={testId}>
          {value}
        </pre>
      ) : (
        <pre
          className="code-block"
          // biome-ignore lint/a11y/useSemanticElements: the file's text is a <pre>; as a region it can be named and scrolled from the keyboard
          role="region"
          aria-label={label.trim()}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls sideways
          tabIndex={0}
          data-testid={testId}
        >
          {value}
        </pre>
      )}
    </div>
  );
}

/**
 * components/connect/PackagedGateChecklist: S6-C (docs/console-completion-plan.md §5.6 "ssh /
 * cli：打包门…页面不假装能建：显示部署清单") — the deployment checklist the "接入一个系统"
 * launcher shows for an ssh / cli kind instead of a form. The files and commands come from
 * `packagedGateDeployment` (`@nexttime/shared`), the same text `scripts/drill-connect-ssh.sh`
 * follows on staging (legacy 1185: the list once left out the ssh command policy, and a gate made
 * by it looked healthy and refused every read). Every path is a placeholder (`<NEXTTIME_DATA>`,
 * `<system>`) — the public-repo red line forbids real data directories here.
 *
 * Two rules the kernel enforces that a reader cannot guess from the compose file alone:
 * `GATE_CONNECTOR` must be a system-specific name, never the generic `ssh` / `cli` (the kernel
 * refuses that announcement, `connector_not_packaged`); and the instance lands `discovered` — an
 * administrator enables it before a workspace sees it (design §6.3 "打包门自注册").
 */
export function PackagedGateChecklist({
  kind,
  gateId = '',
  children,
  testId,
}: PackagedGateChecklistProps) {
  const t = useT();
  const ssh = kind === 'ssh';
  // Same live normalization the launcher's GATE_ID field applies (`lib/gate-input.ts`), so a
  // caller passing raw text still gets a sample the kernel accepts.
  const id = normalizeGateIdInput(gateId.trim());
  const deployment = packagedGateDeployment({ kind, gateId: id });
  const { system, service } = deployment;
  const placeholder = packagedGateIdProblem(id) !== undefined;
  const fileOf = (wanted: PackagedGateFile['id']) =>
    deployment.files.find((file) => file.id === wanted);
  const manifest = fileOf('manifest');
  const policy = fileOf('policy');
  const compose = fileOf('compose');

  return (
    <div className="stack" data-testid={testId}>
      <Notice testId="packaged-gate-notice">
        {t(
          <>
            {ssh ? 'SSH 主机' : '命令行'}
            门带二进制与密钥，是打包门：页面不能替你创建它。请在主机上平台的检出目录里照下面做，不用构建镜像，也不改仓库里的文件；它启动后会自注册，出现在平台「集成
            → 门实例」下（未启用 discovered），本向导会等它出现。
          </>,
          <>
            {ssh ? 'An ssh' : 'A cli'} gate carries a binary and a key, so it is a packaged gate —
            this page cannot create it for you. Follow the steps below on the host, in the
            platform's checkout: nothing is built and no file of the repository is changed. On start
            it announces itself and shows up under the platform's gate instances as discovered, and
            this launcher waits for it.
          </>,
        )}
      </Notice>

      {children}

      <ol className="stack" data-testid="packaged-gate-steps">
        <li>
          {t(
            <>
              选一个稳定的 <code>GATE_ID</code>（2–64
              位小写字母、数字或连字符，以字母或数字开头，例如 <code>gatekeeper-ops-host</code>
              ），填在上面的框里，下面的步骤会跟着换。接入包用去掉 <code>gatekeeper-</code>{' '}
              的那一段作名字，所以不要只写 <code>{kind}</code> 这个通用名。
            </>,
            <>
              Pick a stable <code>GATE_ID</code> (2–64 lowercase letters, digits or hyphens,
              starting with a letter or digit, e.g. <code>gatekeeper-ops-host</code>) and type it
              into the field above; the steps below follow it. The connector is named after the part
              behind <code>gatekeeper-</code>, so never use the generic <code>{kind}</code> alone.
            </>,
          )}
          {placeholder ? null : (
            <>
              {sentenceGap(t)}
              {t(
                <>
                  现在用的是 <code>{id}</code>，接入包 <code>{system}</code>。
                </>,
                <>
                  Now using <code>{id}</code>, connector <code>{system}</code>.
                </>,
              )}
            </>
          )}
        </li>
        <li>
          <div className="stack-s">
            <span>
              {ssh
                ? t(
                    <>
                      建目录和密钥。先把 <code>&lt;target-host&gt;</code>{' '}
                      换成目标地址。命令会打印目标机器的主机指纹和门的公钥：指纹与目标机器上看到的核对一致，公钥加到你准备给门用的那个账户上。私钥只留在主机的{' '}
                      <code>secrets/gatekeepers/{system}/</code>
                      ，只读挂给门，不进内核、不进仓库。重跑这一段不会换掉已有的密钥和主机指纹；地址写错了，或目标真的换了主机密钥，先删掉那里的{' '}
                      <code>known_hosts</code> 再跑，重新核对。
                    </>,
                    <>
                      Create the directories and the key. Replace <code>&lt;target-host&gt;</code>{' '}
                      first. The commands print the target's host fingerprint and the gate's public
                      key: compare the fingerprint with what the target itself shows, and add the
                      public key to the account the gate will use. The private key stays in{' '}
                      <code>secrets/gatekeepers/{system}/</code> on the host, mounted read-only into
                      the gate — never in the kernel, never in the repository. Running this block
                      again keeps the key and the host key that are there; if the address was wrong,
                      or the target really has a new host key, delete <code>known_hosts</code> there
                      first and compare again.
                    </>,
                  )
                : t(
                    <>
                      建目录。目标命令需要的凭证只放主机的{' '}
                      <code>secrets/gatekeepers/{system}/</code>
                      ，只读挂给门，不进内核、不进仓库；放好后把这一段再跑一次。
                    </>,
                    <>
                      Create the directories. Credentials the target command needs live only in{' '}
                      <code>secrets/gatekeepers/{system}/</code> on the host, mounted read-only into
                      the gate — never in the kernel, never in the repository; run this block again
                      once they are there.
                    </>,
                  )}
            </span>
            <CopyBlock
              caption={t('在检出目录里用 root 执行', 'Run as root in the checkout')}
              label={t('准备命令', 'the preparation commands')}
              value={deployment.prepare}
              form="commands"
              placeholder={placeholder}
              testId="packaged-gate-prepare"
            />
          </div>
        </li>
        <li>
          <div className="stack-s">
            <span>
              {t(
                <>
                  写操作清单：门能做的每一个操作。先用这一条只读的把门接通，再按{' '}
                  <code>docs/runbooks/add-gatekeeper.md</code> 第 6 节加你要的。
                  {ssh ? '目标不是 Linux 时，把命令换成它自己的只读命令。' : ''}
                </>,
                <>
                  Write the manifest: every operation the gate can do. Get the gate through with
                  this one read first, then add yours by{' '}
                  <code>docs/runbooks/add-gatekeeper.md</code> §6.
                  {ssh
                    ? ' If the target is not Linux, use a read-only command of its own instead.'
                    : ''}
                </>,
              )}
            </span>
            {manifest ? (
              <CopyBlock
                caption={<code>{manifest.path}</code>}
                label={t('操作清单', 'the manifest')}
                value={manifest.content}
                form="file"
                placeholder={placeholder}
                testId="packaged-gate-manifest"
              />
            ) : null}
          </div>
        </li>
        {policy ? (
          <li>
            <div className="stack-s">
              <span>
                {t(
                  <>
                    写命令策略：哪些命令算只读。操作清单里每一条只读命令都要有一条{' '}
                    <code>observe</code> 规则匹配它，没有匹配到的，门按「未分类」拒绝执行。
                  </>,
                  <>
                    Write the command policy: which commands count as reads. Every read-only command
                    in the manifest needs an <code>observe</code> rule that matches it; one no rule
                    matches is unclassified, and the gate refuses to run it.
                  </>,
                )}
              </span>
              <CopyBlock
                caption={<code>{policy.path}</code>}
                label={t('命令策略', 'the command policy')}
                value={policy.content}
                form="file"
                placeholder={placeholder}
                testId="packaged-gate-policy"
              />
            </div>
          </li>
        ) : null}
        <li>
          <div className="stack-s">
            <span>
              {t(
                <>
                  把服务写进本机的叠加文件 <code>docker-compose.override.yml</code>。compose
                  自动把它和仓库里的 <code>docker-compose.yml</code>{' '}
                  合在一起，升级时不会被覆盖。文件里已经有别的服务时，只把 <code>{service}</code>{' '}
                  这一段加到它的 <code>services:</code> 下。
                  {ssh ? (
                    <>
                      把 <code>&lt;target-host&gt;</code> 和 <code>&lt;user&gt;</code>{' '}
                      换成目标地址和账户。
                    </>
                  ) : null}
                </>,
                <>
                  Put the service into this host's own <code>docker-compose.override.yml</code>.
                  Compose merges it with the repository's <code>docker-compose.yml</code> by itself,
                  and an upgrade leaves it alone. If the file already holds other services, add only
                  the <code>{service}</code> part under its <code>services:</code>.
                  {ssh ? (
                    <>
                      {' '}
                      Replace <code>&lt;target-host&gt;</code> and <code>&lt;user&gt;</code> with
                      the target's address and account.
                    </>
                  ) : null}
                </>,
              )}
            </span>
            {compose ? (
              <CopyBlock
                caption={<code>{compose.path}</code>}
                label={t(' compose 片段', 'the compose block')}
                value={compose.content}
                form="file"
                placeholder={placeholder}
                testId="packaged-gate-compose"
              />
            ) : null}
            {ssh ? null : (
              <span className="text-2">
                {t(
                  '这个镜像里只有 Node 和基本的系统命令。操作清单要用别的命令时，换成你自己以它为底做好的镜像。',
                  'This image holds Node and the basic system commands only. If the manifest needs another command, use an image of your own made from it.',
                )}
              </span>
            )}
          </div>
        </li>
        <li>
          <div className="stack-s">
            <span>
              {t(
                '启动。日志里出现 announce: registered with the kernel，就是登记上了；没有的话，日志会写原因。',
                'Start it. "announce: registered with the kernel" in the log means it is registered; if it is not there, the log says why.',
              )}
            </span>
            <CopyBlock
              caption={t('在检出目录里用 root 执行', 'Run as root in the checkout')}
              label={t('启动命令', 'the start commands')}
              value={deployment.start}
              form="commands"
              placeholder={placeholder}
              testId="packaged-gate-start"
            />
          </div>
        </li>
        <li>
          {t(
            <>
              它出现在平台「集成 → 门实例」后，管理员<strong>启用</strong>
              它（接入包 <code>{system}</code> 登记时就是<strong>平台预置</strong>），工作区 owner
              就能在「系统与授权」启用。
            </>,
            <>
              Once it shows up under Platform → Integrations, an administrator{' '}
              <strong>enables</strong> it (its connector <code>{system}</code> is{' '}
              <strong>platform-preset</strong> from the start), and a workspace owner can enable it
              on Systems &amp; access.
            </>,
          )}
        </li>
      </ol>
    </div>
  );
}

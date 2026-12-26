import { isGenericConnector } from './wire/gate-instance-fields.js';
import { PLATFORM_STATE_GATE_ID_PATTERN } from './wire/platform-state.js';

/**
 * packaged-gate: how a person puts a packaged ssh / cli gate on the host (legacy 1185) — the files
 * and commands the console's 「接入一个系统」 launcher shows (`PackagedGateChecklist.tsx`) and the
 * rehearsal follows to the letter (`scripts/drill-connect-ssh.sh`, through this package in the
 * kernel image). One text for both: a step the console leaves out fails the rehearsal.
 *
 * Where things go (docs/runbooks/add-gatekeeper.md §4b):
 *   - the service goes into `docker-compose.override.yml`, this host's own additions, which compose
 *     merges over `docker-compose.yml` by itself. The checkout holds a link, git-ignored; the file
 *     is `<NEXTTIME_DATA>/config/docker-compose.override.yml`, so the nightly backup has it and an
 *     upgrade's checkout never meets a changed tracked file;
 *   - the manifest and the command policy go into `<NEXTTIME_DATA>/config/gatekeepers/<system>/`,
 *     mounted read-only: the gate cannot rewrite what it is held to;
 *   - the image is `gate-host`'s, which every release publishes: the same gatekeeper-base build, so
 *     nothing is built on the host and an upgrade moves the gate with the platform.
 *
 * Only placeholders and file paths, never a credential: the key is made on the host, in
 * `secrets/gatekeepers/<system>/`, and is read by the gate alone. That directory is the gates' own:
 * directly under `secrets/`, a system could have the name of one the platform keeps (`setup`,
 * `llm-provider-keys`), and its gate would be given what is in there.
 */

export type PackagedGateKind = 'ssh' | 'cli';

/** The gate services docker-compose.yml defines itself. An override file that names one again does
 *  not add a gate, it rewrites the platform's own. */
export const BUILT_IN_GATE_SERVICES: readonly string[] = [
  'gatekeeper-docker',
  'gatekeeper-ragflow',
];

/** Why a `GATE_ID` cannot name a new packaged gate: `format` breaks the kernel's rule, `taken` is
 *  one of the platform's own gates, `generic` names no system — nothing behind `gatekeeper-`, or a
 *  transport kind, which the kernel refuses as a connector name (`connector_not_packaged`). */
export type PackagedGateIdProblem = 'format' | 'taken' | 'generic';

function systemOf(gateId: string): string {
  return gateId.replace(/^gatekeeper-/, '');
}

export function packagedGateIdProblem(gateId: string): PackagedGateIdProblem | undefined {
  const system = systemOf(gateId);
  if (system === '' && gateId !== '') return 'generic';
  if (!PLATFORM_STATE_GATE_ID_PATTERN.test(gateId) || !/^[a-z0-9]/.test(system)) return 'format';
  if (BUILT_IN_GATE_SERVICES.includes(`gatekeeper-${system}`)) return 'taken';
  if (isGenericConnector(system)) return 'generic';
  return undefined;
}

export interface PackagedGateFile {
  readonly id: 'manifest' | 'policy' | 'compose';
  readonly path: string;
  readonly content: string;
}

export interface PackagedGateDeployment {
  /** The connector and directory name: the gate id without `gatekeeper-`. */
  readonly system: string;
  /** The compose service name. */
  readonly service: string;
  /** Shell, as root from the checkout root: directories, the ssh key and the target's host key, the
   *  link. Can be run again: a key that is there stays. */
  readonly prepare: string;
  /** What to write, in order. */
  readonly files: readonly PackagedGateFile[];
  /** Shell, as root from the checkout root: (re)start the gate on what the files now hold, and read
   *  what it says. */
  readonly start: string;
}

const DATA_DIR_LINE = `D=$(sed -n 's/^NEXTTIME_DATA=//p' .env | tail -n 1)`;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** One read-only Operation to start from; the reader adds the rest (add-gatekeeper.md §6). */
function sampleOperation(kind: PackagedGateKind): Record<string, unknown> {
  return {
    name: kind === 'ssh' ? 'system.uptime' : 'system.time',
    description: kind === 'ssh' ? 'How long the system has been up.' : 'The current UTC time.',
    binding: { kind, command_template: kind === 'ssh' ? 'uptime' : 'date -u' },
    params_schema: { type: 'object', properties: {}, additionalProperties: false },
    mode: 'observe',
    blast_radius: 'low',
    reversibility: false,
    auto_approvable: true,
    await_decision: false,
    reads: [],
    writes: [],
  };
}

/** The deployment of the packaged gate `gateId`; an id that cannot name one leaves placeholders. */
export function packagedGateDeployment(options: {
  readonly kind: PackagedGateKind;
  readonly gateId: string;
}): PackagedGateDeployment {
  const { kind } = options;
  const usable = packagedGateIdProblem(options.gateId) === undefined;
  const gateId = usable ? options.gateId : '<gate-id>';
  const system = usable ? systemOf(options.gateId) : '<system>';
  const service = `gatekeeper-${system}`;
  const ssh = kind === 'ssh';

  const compose = [
    'services:',
    `  ${service}:`,
    '    image: nexttime-ai-gate-host',
    '    pull_policy: never',
    '    secrets:',
    '      - gate_token',
    '      - { source: internal_gate_to_kernel, target: internal_token }',
    '    environment:',
    '      # No password or token here: the kernel can read this file. They go into',
    `      # secrets/gatekeepers/${system}/, which only this gate reads.`,
    `      GATE_TRANSPORT_KIND: ${kind}`,
    `      GATE_ID: "${gateId}"`,
    `      GATE_CONNECTOR: "${system}"`,
    `      GATE_SERVICE_NAME: ${service}`,
    '      KERNEL_URL: http://kernel:8080',
    '      GATE_PORT: "8090"',
    '      GATE_MANIFEST_FILE: /data/config/manifest.json',
    ...(ssh
      ? [
          '      GATE_SSH_POLICY_FILE: /data/config/policy.json',
          '      GATE_SSH_HOST: "<target-host>"',
          '      GATE_SSH_PORT: "22"',
          '      GATE_SSH_USER: "<user>"',
          '      GATE_SSH_IDENTITY_FILE: /data/secrets/id_ed25519',
          '      GATE_SSH_KNOWN_HOSTS_FILE: /data/secrets/known_hosts',
          '      GATE_SSH_STRICT_HOST_KEY_CHECKING: "yes"',
        ]
      : []),
    '    volumes:',
    `      - "\${NEXTTIME_DATA}/gatekeepers/${system}:/data/gate"`,
    `      - "\${NEXTTIME_DATA}/config/gatekeepers/${system}:/data/config:ro"`,
    `      - "\${NEXTTIME_DATA}/secrets/gatekeepers/${system}:/data/secrets:ro"`,
    '    networks: [control]',
    '    restart: unless-stopped',
    '    read_only: true',
    '    tmpfs: ["/tmp"]',
    '    cap_drop: [ALL]',
    '    security_opt: ["no-new-privileges:true"]',
    '    logging: { driver: json-file, options: { max-size: "50m", max-file: "3" } }',
    '',
  ].join('\n');

  const prepare = [
    DATA_DIR_LINE,
    `S="$D/secrets/gatekeepers/${system}"`,
    ...(ssh ? ["HOST='<target-host>'; PORT=22"] : []),
    `mkdir -p "$D/config/gatekeepers/${system}" "$D/gatekeepers/${system}" "$S"`,
    ...(ssh
      ? [
          `[ -e "$S/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -C ${service} -f "$S/id_ed25519"`,
          // Read once: a person has compared it with the target, and the gate reads this file at
          // every call. Run again, whatever answers now must not take its place.
          // OpenSSH 9.8+ also writes the target's version there, as a comment: not a host key.
          `grep -qs '^[^#]' "$S/known_hosts" || ssh-keyscan -p "$PORT" "$HOST" >"$S/known_hosts"`,
          `grep -qs '^[^#]' "$S/known_hosts" || echo "no host key from $HOST"`,
          `ssh-keygen -lf "$S/known_hosts"`,
          `cat "$S/id_ed25519.pub"`,
        ]
      : []),
    `chown 10001:10001 "$D/gatekeepers/${system}"`,
    `chown -R root:10001 "$S"; chmod -R u=rwX,g=rX,o= "$S"`,
    '[ -e docker-compose.override.yml ] || ln -sf "$D/config/docker-compose.override.yml" docker-compose.override.yml',
  ].join('\n');

  const start = [
    DATA_DIR_LINE,
    `chmod -R a+rX "$D/config/gatekeepers/${system}"`,
    // Recreated: compose does not see a change inside the two mounted files, so a plain `up` after
    // an edit would leave the gate on the old ones.
    `docker compose up -d --no-build --force-recreate ${service}`,
    `sleep 5; docker compose logs --tail 20 ${service}`,
  ].join('\n');

  return {
    system,
    service,
    prepare,
    files: [
      {
        id: 'manifest',
        path: `<NEXTTIME_DATA>/config/gatekeepers/${system}/manifest.json`,
        content: json([sampleOperation(kind)]),
      },
      ...(ssh
        ? [
            {
              id: 'policy' as const,
              path: `<NEXTTIME_DATA>/config/gatekeepers/${system}/policy.json`,
              content: json([
                { pattern: '^uptime$', mode: 'observe', blastRadius: 'low', autoApprovable: true },
              ]),
            },
          ]
        : []),
      {
        id: 'compose',
        path: '<NEXTTIME_DATA>/config/docker-compose.override.yml',
        content: compose,
      },
    ],
    start,
  };
}

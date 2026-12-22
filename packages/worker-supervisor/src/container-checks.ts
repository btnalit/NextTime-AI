/**
 * container-checks: which of the platform's own checks a Worker container failed, read from its
 * output before the container is removed (legacy 1163). `entrypoint.sh` prints one
 * `nexttime-selfcheck …` line per check before pi starts, and the platform extension one
 * `nexttime-runtime …` line when it ends the runtime (`runtime-stop.ts`); both go with the
 * container, and what is left otherwise is an exit code.
 *
 * The same output carries pi's RPC events — the conversation — and whatever the agent's own shell
 * can write to it. So nothing is copied from it: a line only selects one of the entries below, and
 * what is returned is that entry's own text. A failed check that is not listed (an image from
 * another release) comes out as `check=unrecognized`, without what it said; the names behind
 * `vars=` are left out too. An entry says what the container printed, not that the platform saw
 * it happen: the agent can print a listed line itself.
 *
 * `container-checks.test.ts` fails while this list and what the runtime image prints differ.
 */

/** Every check line that says something is wrong, up to its `reason`. `ok`, `off` and `skip` are
 *  not listed: they explain no exit. */
export const CONTAINER_CHECK_LINES: readonly string[] = [
  'nexttime-selfcheck check=runtime_root result=fail reason=test_only_variable_set',
  'nexttime-selfcheck check=admin_prompt result=fail reason=platform_prompt_missing',
  'nexttime-selfcheck check=builtin_tools result=fail reason=unknown_value',
  'nexttime-selfcheck check=models_json result=fail reason=empty_mount',
  'nexttime-selfcheck check=api_key_env result=fail',
  'nexttime-selfcheck check=handle_env result=fail reason=capability_handle_not_source_bound',
  'nexttime-selfcheck check=handle_env result=fail reason=token_shaped_value',
  'nexttime-selfcheck check=handle_binding result=fail reason=hostname_not_a_container_id',
  'nexttime-selfcheck check=handle_binding result=fail reason=address_bound_to_another_container',
  'nexttime-selfcheck check=handle_binding result=fail reason=address_not_bound',
  'nexttime-selfcheck check=egress_no_direct_route result=fail reason=direct_connection_succeeded',
  'nexttime-selfcheck check=egress_denied result=fail reason=direct_request_allowed',
  'nexttime-selfcheck check=egress_denied result=fail reason=proxied_request_allowed',
  'nexttime-selfcheck check=egress_via_proxy result=fail reason=no_proxy_configured',
  'nexttime-selfcheck check=egress_via_proxy result=warn reason=proxied_request_failed',
  'nexttime-runtime check=model_address result=fail reason=not_the_platform_address',
  'nexttime-runtime check=model_address result=fail reason=unverifiable',
  'nexttime-runtime check=pi_agent_dir result=fail reason=restore_failed',
];

const known: ReadonlySet<string> = new Set(CONTAINER_CHECK_LINES);

const CHECK_LINE =
  /^(nexttime-(?:selfcheck|runtime)) check=\S+ result=(fail|warn)(?: reason=\S+)?(?= |$)/;

/** The checks `output` says failed (or warned), each once, in the order they were printed. */
export function containerChecks(output: string): string[] {
  const found = new Set<string>();
  for (const line of output.split('\n')) {
    const match = CHECK_LINE.exec(line);
    if (!match) continue;
    const [text, source, result] = match;
    found.add(known.has(text) ? text : `${source} check=unrecognized result=${result}`);
  }
  return [...found];
}

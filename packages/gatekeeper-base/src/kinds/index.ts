export type {
  Transport,
  TransportKind,
  TransportInvokeContext,
  TransportInvokeResult,
} from './types.js';

export {
  HttpTransport,
  encodePathSegment,
  gateOwnedParamsOf,
  importOpenApi,
  isGateOwnedHeader,
  isGateOwnedQueryParam,
  MAX_OPENAPI_DOCUMENT_BYTES,
  readOpenApiDocument,
  resolveBindingUrl,
} from './http.js';
export type {
  GateOwnedParam,
  GateOwnedParamLocation,
  HttpTransportOptions,
  OpenApiDocumentLike,
} from './http.js';

export { MAX_MCP_TOOLS_LIST_BYTES, McpTransport, importMcpTools } from './mcp.js';
export type { McpTransportOptions, McpToolLike, McpToolsListResult } from './mcp.js';

export {
  NO_REDIRECTS,
  isRedirectStatus,
  redirectRefusalMessage,
  redirectTargetForDisplay,
  refuseRedirect,
} from './redirect.js';
export type { RedirectAdvice } from './redirect.js';

export {
  UNCHECKED_ANSWER,
  credentialEchoLine,
  injectedCredentialMask,
} from './injected-credential.js';
export type { InjectedCredentialMask } from './injected-credential.js';

export { CliTransport, renderCommandTemplate } from './cli.js';
export type { CliTransportOptions, ExecFileFn } from './cli.js';

export { SshPolicyTableSchema, SshTransport, classifyCommand } from './ssh.js';
export type {
  SshTransportOptions,
  SshTarget,
  SshPolicyRule,
  SshClassification,
  SshExecFn,
} from './ssh.js';

import { z } from "zod";

export const contractVersion = "ors.v1";
export const id = z.string().uuid();
export const action = z.enum(["ssh.disk.v1", "gitlab.runner.assign.v1"]);
export const params = z.union([z.strictObject({ volumeRef: z.literal("root") }), z.strictObject({})]);
export const requestArgs = z.strictObject({
  actionId: action,
  targetRef: id,
  requestKey: id,
  params,
  deviceId: id.optional(),
});
export const actionArgs = z.strictObject({ actionId: action.optional(), deviceId: id.optional() });
export const queryArgs = z.strictObject({ requestId: id });
export const authRef = z.string().regex(/^[0-9a-z-]{1,48}[.][a-f0-9-]{36}[.][a-f0-9-]{36}$/);
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const binding = z.strictObject({
  deployment: z.string().regex(/^[0-9a-z-]{1,48}$/),
  ownerId: id,
  clientId: z.string().min(1).max(200),
  resource: z.string().url().max(250),
  deviceId: id.nullable(),
});
export const callback = z.strictObject({
  version: z.literal(contractVersion),
  authRef,
  requestId: id,
  digest,
  binding,
});
export const responseState = z.enum([
  "PENDING", "APPROVED", "CLAIMED", "RUNNING", "SUCCEEDED", "DENIED",
  "CANCELLED", "CANCEL_REQUESTED", "EXPIRED", "FAILED", "UNKNOWN",
]);
export const receipt = z.strictObject({
  requestId: id,
  digest,
  state: responseState,
  expiresAt: z.number().int().positive(),
});
export const actionList = z.strictObject({
  actions: z.array(z.strictObject({ actionId: action, targetRef: id, alias: z.string().min(1).max(48), params })).max(20),
});
export const summary = z.strictObject({
  requestId: id,
  state: responseState,
  expiresAt: z.number().int().positive(),
  reasonCode: z.enum([
    "TIME_LIMIT", "AUTH_CONTEXT_LOST", "AUTHORIZATION_REVOKED", "CREDENTIAL_UNAVAILABLE",
    "DEPENDENCY_UNAVAILABLE", "ACTION_OUTCOME_UNKNOWN", "PROCESS_OUTCOME_UNKNOWN", "OWNER_DENIED",
    "OWNER_CANCELLED", "CREDENTIAL_ROTATED", "CREDENTIAL_DISABLED", "CREDENTIAL_REVOKED",
    "CREDENTIAL_DELETED", "OWNER_FROZEN", "SESSION_REVOKED", "AUTHENTICATOR_DISABLED",
    "GITLAB_POLICY_REJECTED", "SSH_QUERY_FAILED", "GITLAB_QUERY_FAILED", "EXECUTOR_UNAVAILABLE",
    "CREDENTIAL_FORMAT_UNSUPPORTED", "RELATION_PRESENT", "RESTORED_AUTHORIZATION_LOST", "RESTORED_OUTCOME_UNKNOWN",
  ]).nullable(),
  // Results remain on the phone. This schema is independent of executor or upstream output.
});
export type Binding = z.infer<typeof binding>;
export type RequestArgs = z.infer<typeof requestArgs>;
export type Callback = z.infer<typeof callback>;

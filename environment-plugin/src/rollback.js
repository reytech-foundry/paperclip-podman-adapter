/**
 * Pure helpers for the supported-route rollback procedure.
 *
 * The live window records the agent's exact prior `defaultEnvironmentId` at
 * precondition step 0. Rollback restores that value instead of unconditionally
 * clearing the field. Keeping the transformation here makes both the prior-null
 * and prior-non-null cases testable offline.
 */

/**
 * Build the `PATCH /api/agents/<AGENT_ID>` body that restores the prior binding.
 *
 * @param {string|null|undefined} priorDefaultEnvironmentId value recorded at step 0
 * @returns {{ defaultEnvironmentId: string|null }}
 */
export function buildRollbackAgentPatch(priorDefaultEnvironmentId) {
  const value =
    typeof priorDefaultEnvironmentId === "string" && priorDefaultEnvironmentId.length > 0
      ? priorDefaultEnvironmentId
      : null;
  return { defaultEnvironmentId: value };
}

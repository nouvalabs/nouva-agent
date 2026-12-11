/**
 * Which service variables a Dockerfile build receives as BuildKit secrets (#532).
 *
 * The agent passes each variable to `buildctl` as `--secret id=<NAME>,env=<NAME>`, and the Compose
 * migration planner tells the operator which variable a Compose build secret becomes, so both read
 * the rule here. It imports nothing so the public agent mirror can ship it as is.
 */

/**
 * buildctl parses a `--secret` value as CSV fields. A name holding `,`, `=` or a quote could add a
 * `src=` field of its own and have buildctl read a file from the agent's host into the build, so
 * only names made of letters, digits, `_`, `.` and `-` become secrets.
 */
const BUILD_SECRET_ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

export function isBuildSecretId(name: string): boolean {
  return BUILD_SECRET_ID_PATTERN.test(name);
}

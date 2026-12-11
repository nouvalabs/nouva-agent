/**
 * The stable private address of an app or worker service (#527): a DNS name other services of its
 * project reach it at over the project's Docker network, whatever deployment is serving.
 *
 * It is `<service name>.<first 8 characters of the environment id>.internal`. Every environment of a
 * project shares one Docker network, so the environment is part of the name; the service name is
 * unique within a project today, which keeps two services from ever sharing one. `.internal` is the
 * top-level domain reserved for private use, so the name can never be a public one, and no container
 * name the agent assigns contains a dot, so it cannot collide with one either.
 *
 * The agent mirror ships this module, so it imports nothing.
 */

const SERVICE_NAME_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ENVIRONMENT_LABEL = /^[a-z0-9]{8}$/;
const PRIVATE_HOSTNAME = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.([a-z0-9]{8})\.internal$/;
/** A DNS label holds at most 63 characters. */
const MAX_LABEL_LENGTH = 63;

/**
 * The private hostname of a service, or `null` when its name or environment id cannot form one: a
 * name that is not a DNS label, or an environment id shorter than eight letters and digits.
 */
export function buildServicePrivateHostname(input: {
  serviceName: string;
  environmentId: string;
}): string | null {
  const environmentLabel = input.environmentId.slice(0, 8).toLowerCase();
  if (
    input.serviceName.length > MAX_LABEL_LENGTH ||
    !SERVICE_NAME_LABEL.test(input.serviceName) ||
    !ENVIRONMENT_LABEL.test(environmentLabel)
  ) {
    return null;
  }
  return `${input.serviceName}.${environmentLabel}.internal`;
}

/**
 * Whether a value has the shape of a private hostname. An app's internal host was its deployment's
 * container name before #527, which never has this shape, so this also tells whether the agent has
 * given a service its stable address yet.
 */
export function isServicePrivateHostname(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const match = PRIVATE_HOSTNAME.exec(value);
  return match !== null && (match[1]?.length ?? 0) <= MAX_LABEL_LENGTH;
}

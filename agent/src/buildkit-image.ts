import type { DockerApiClient } from "./docker-api.js";

type BuildkitImageDocker = Pick<
  DockerApiClient,
  "inspectImage" | "pullImage" | "inspectContainer" | "removeContainer"
>;

export interface EnsureBuildkitImageInput {
  image: string;
  /** The long-lived daemon container older agents kept; nothing builds against it any more. */
  legacyContainerName: string;
  /** Ends a pull of a missing image after this long, even one still making progress. */
  pullDeadlineMs?: number;
}

/**
 * Every build runs against its own scoped daemon, because a daemon has to carry the deploying
 * service's resource limits and the control plane always sends them. The long-lived
 * `nouva-buildkitd` container therefore never built anything — it sat at 0% CPU holding a cache
 * nothing read (#184). What is worth doing up front is having the image on disk, so the first build
 * of a fresh server does not pay for the pull, and so a Docker or registry problem surfaces during
 * validation rather than mid-deploy.
 *
 * The registry is asked only when the image is absent. The tag is pinned, so a copy on disk is the
 * right one, and this runs on every heartbeat: pulling each time put a Docker Hub round trip inside
 * the heartbeat, where one that hung outlasted the heartbeat watchdog and restarted the agent.
 */
export async function ensureBuildkitImage(
  docker: BuildkitImageDocker,
  input: EnsureBuildkitImageInput
): Promise<void> {
  if (await docker.inspectContainer(input.legacyContainerName)) {
    await docker.removeContainer(input.legacyContainerName, true);
  }

  if (await docker.inspectImage(input.image)) {
    return;
  }

  await docker.pullImage(input.image, undefined, input.pullDeadlineMs);
}

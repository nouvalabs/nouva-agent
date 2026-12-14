import { describe, expect, test } from "bun:test";
import { ensureBuildkitImage } from "./buildkit-image.js";

const IMAGE = "moby/buildkit:v0.17.0";
const LEGACY_CONTAINER = "nouva-buildkitd";

function createDocker(state: { imagePresent: boolean; legacyContainer?: boolean }) {
  const calls: string[] = [];
  return {
    calls,
    docker: {
      inspectImage: async (image: string) => {
        calls.push(`inspectImage ${image}`);
        return state.imagePresent ? { Id: "sha256:present" } : null;
      },
      pullImage: async (image: string, _auth?: unknown, deadlineMs?: number) => {
        calls.push(`pullImage ${image} ${deadlineMs ?? "no deadline"}`);
      },
      inspectContainer: async (name: string) => {
        calls.push(`inspectContainer ${name}`);
        return state.legacyContainer ? { Id: "legacy" } : null;
      },
      removeContainer: async (name: string, force?: boolean) => {
        calls.push(`removeContainer ${name} ${force}`);
      },
    } as unknown as Parameters<typeof ensureBuildkitImage>[0],
  };
}

describe("ensureBuildkitImage", () => {
  test("does not contact the registry when the image is already on disk", async () => {
    const { docker, calls } = createDocker({ imagePresent: true });

    await ensureBuildkitImage(docker, { image: IMAGE, legacyContainerName: LEGACY_CONTAINER });

    expect(calls).toContain(`inspectImage ${IMAGE}`);
    expect(calls.filter((call) => call.startsWith("pullImage"))).toEqual([]);
  });

  test("pulls the image when it is missing, within the caller's deadline", async () => {
    const { docker, calls } = createDocker({ imagePresent: false });

    await ensureBuildkitImage(docker, {
      image: IMAGE,
      legacyContainerName: LEGACY_CONTAINER,
      pullDeadlineMs: 60_000,
    });

    expect(calls).toContain(`pullImage ${IMAGE} 60000`);
  });

  test("sets no deadline on the pull when the caller gives none", async () => {
    const { docker, calls } = createDocker({ imagePresent: false });

    await ensureBuildkitImage(docker, { image: IMAGE, legacyContainerName: LEGACY_CONTAINER });

    expect(calls).toContain(`pullImage ${IMAGE} no deadline`);
  });

  test("a failed lookup reaches the caller instead of being read as a missing image", async () => {
    const { docker, calls } = createDocker({ imagePresent: true });
    docker.inspectImage = async () => {
      throw new Error("Docker API timed out");
    };

    await expect(
      ensureBuildkitImage(docker, { image: IMAGE, legacyContainerName: LEGACY_CONTAINER })
    ).rejects.toThrow("Docker API timed out");
    expect(calls.filter((call) => call.startsWith("pullImage"))).toEqual([]);
  });

  test("a failed pull reaches the caller, so validation reports it", async () => {
    const { docker } = createDocker({ imagePresent: false });
    docker.pullImage = async () => {
      throw new Error("Docker API exceeded its 60000ms deadline: POST /images/create");
    };

    await expect(
      ensureBuildkitImage(docker, { image: IMAGE, legacyContainerName: LEGACY_CONTAINER })
    ).rejects.toThrow("exceeded its 60000ms deadline");
  });

  test("still removes the legacy daemon container", async () => {
    const { docker, calls } = createDocker({ imagePresent: true, legacyContainer: true });

    await ensureBuildkitImage(docker, { image: IMAGE, legacyContainerName: LEGACY_CONTAINER });

    expect(calls).toContain(`removeContainer ${LEGACY_CONTAINER} true`);
  });
});

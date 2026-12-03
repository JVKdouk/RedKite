import assert from "node:assert/strict";
import { describe, it } from "node:test";

import config from "./deployment.js";
import type { Built, Context, Plugin, Run, Step } from "../src/index.js";
import { Docker, sentry, silent, topologyFor, withPluginBuilds } from "../src/index.js";
import { fakeHost, RELEASE } from "./fakes.js";

// The build half is asserted on the config it produces, and the upload half on
// the docker command it sends. The CLI itself was proved in node:24-alpine

const BUILDER = "acme-staging-backend-builder:abc1234-000000000000";

const built: Built = {
  environment: "staging",
  network: "acme-staging-network",
  services: [],
  apps: [
    {
      name: "backend",
      container: "acme-staging-backend",
      release: RELEASE,
      fingerprint: "000000000000",
      cached: false,
      builderTag: BUILDER,
    },
  ],
} as Built;

function setup(run: Run = "deploy") {
  const host = fakeHost();
  const warned: string[] = [];

  const context: Context = {
    config,
    environment: "staging",
    run,
    topology: topologyFor(config, "staging"),
    host: host.host,
    docker: new Docker(host.host),
    secrets: { bitwarden: { read: async () => "SENTRY_AUTH_TOKEN=token\n" } },
    log: Object.assign((message: string) => message, { ...silent, warn: (m: string) => warned.push(m) }),
    task: { detail: () => {}, line: () => {}, done: () => {}, fail: () => {}, step: () => silent.step("") },
  };

  return { host, context, warned };
}

function uploadOf(plugin: Plugin) {
  const [step] = plugin.steps ?? [];
  assert.ok(step, "sentry registered no step");

  return step as Step<`build:after:${string}`>;
}

const plugin = sentry({ org: "acme", apps: { backend: { output: "dist", project: "acme-api" } } });

describe("writing debug ids into the build", () => {
  it("runs after the app's own build steps", () => {
    const withMaps = withPluginBuilds({ ...config, plugins: [plugin] });
    const steps = withMaps.apps.find((app) => app.name === "backend")?.build.steps ?? [];
    const own = config.apps.find((app) => app.name === "backend")?.build.steps ?? [];

    assert.deepEqual(steps.slice(0, own.length), own);
    assert.match(steps.at(-2) ?? "", /^npm install --global .*@sentry\/cli@/);
    assert.equal(steps.at(-1), "sentry-cli sourcemaps inject 'dist'");
  });

  it("leaves an app it was not given alone", () => {
    const withMaps = withPluginBuilds({ ...config, plugins: [plugin] });
    const before = config.apps.find((app) => app.name === "frontend");
    const after = withMaps.apps.find((app) => app.name === "frontend");

    assert.equal(after, before);
  });

  // A build step for an app that does not exist would otherwise do nothing, quietly
  it("refuses to add to an app the deployment does not have", () => {
    const stray = sentry({ apps: { worker: { output: "dist" } } });
    assert.throws(() => withPluginBuilds({ ...config, plugins: [stray] }), /worker, which is no app/);
  });

  it("refuses a config naming no app at all", () => {
    assert.throws(() => sentry({ apps: {} }), /names no app/);
  });
});

describe("uploading the maps once the build is done", () => {
  it("hangs itself after the build, where the builder image exists", () => {
    assert.equal(uploadOf(plugin).point, "build:after:sentry-backend");
  });

  it("uploads from the builder image with the app's secrets and its release", async () => {
    const { host, context } = setup();
    await uploadOf(plugin).run(built, context);

    const upload = host.commands.find((command) => command.includes("sourcemaps upload"));
    assert.ok(upload, "no upload was run");

    assert.match(upload, /^run --rm --env-file \S+ --workdir \/app /);
    assert.ok(upload.includes(BUILDER));
    assert.ok(upload.includes(`--release '${RELEASE}'`));
    assert.ok(upload.includes("--org 'acme' --project 'acme-api' 'dist'"));
  });

  it("leaves org and project to the app's secrets when not given", async () => {
    const bare = sentry({ apps: { backend: { output: "dist" } } });
    const { host, context } = setup();
    await uploadOf(bare).run(built, context);

    const upload = host.commands.find((command) => command.includes("sourcemaps upload")) ?? "";
    assert.ok(!upload.includes("--org") && !upload.includes("--project"), upload);
  });

  it("uploads nothing on a verify run", async () => {
    const { host, context } = setup("verify");
    await uploadOf(plugin).run(built, context);

    assert.ok(!host.commands.some((command) => command.includes("sourcemaps upload")));
  });

  it("warns and carries on when the upload fails", async () => {
    const { host, context, warned } = setup();
    host.refuse("sourcemaps upload");

    await uploadOf(plugin).run(built, context);
    assert.match(warned[0] ?? "", /backend source maps were not uploaded/);
  });

  it("stops the deploy when the upload fails and it was told the maps are required", async () => {
    const strict = sentry({ required: true, apps: { backend: { output: "dist" } } });
    const { host, context } = setup();
    host.refuse("sourcemaps upload");

    await assert.rejects(
      async () => await uploadOf(strict).run(built, context),
      /backend source maps were not uploaded/,
    );
  });

  it("refuses before the run an app the deployment does not have", () => {
    const stray = sentry({ apps: { worker: { output: "dist" } } });
    assert.throws(() => uploadOf(stray).check?.({ config, environment: "staging" }), /worker/);
  });
});

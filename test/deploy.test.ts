import assert from "node:assert/strict";
import { describe, it } from "node:test";

import config from "./deployment.js";
import type { Deployment, Log, Task } from "../src/index.js";
import {
  bitwarden,
  deploy,
  fingerprintOf,
  migrate,
  plannedServices,
  postgres,
  topologyFor,
} from "../src/index.js";
import { fakeHost } from "./fakes.js";

const topology = topologyFor(config, "staging");
const front = topology.apps.find((app) => app.name === "frontend")!;
const back = topology.apps.find((app) => app.name === "backend")!;

const HEALTHY = {
  [front.container]: '{"status":"ok"}',
  [back.container]: '{"status":"up","redis":"up","database":"up"}',
};

const secrets = {
  bitwarden: {
    read: async (id: string) =>
      id === "4e69cf19-d708-4e65-b00b-b43a014ecd89"
        ? "{}"
        : "DATABASE_URL=postgres://user:pw@db.internal:5432/app\n",
  },
};

// What each service would be created from, so a test can say whether one matches
function fingerprints() {
  const entries = plannedServices(config, topology).map(
    (item) => [item.service.container, fingerprintOf(item, topology)] as const,
  );

  return Object.fromEntries(entries);
}

async function run(options: {
  existing?: string[];
  bodies?: Record<string, string>;
  specs?: Record<string, string>;
} = {}) {
  const host = fakeHost({ existing: options.existing, specs: options.specs });

  for (const [container, body] of Object.entries(options.bodies ?? HEALTHY)) {
    host.respond(container, body);
  }

  const result = await deploy({
    config,
    environment: "staging",
    host: host.host,
    secrets,
    health: { sleep: async () => {} },
  });

  return { result, host };
}

// Asserts the message, and that the host is still untouched
async function refuses(broken: Deployment, message: RegExp) {
  const host = fakeHost();

  await assert.rejects(
    () =>
      deploy({
        config: broken,
        environment: "staging",
        host: host.host,
        secrets,
        health: { sleep: async () => {} },
      }),
    message,
  );

  return host;
}

describe("deploy", () => {
  it("reports success when every app answers healthily", async () => {
    const { result } = await run();

    assert.equal(result.ok, true);
    assert.deepEqual(result.released.sort(), [back.container, front.container].sort());
    assert.deepEqual(result.reverted, []);
  });

  it("creates the network from the derived cidr", async () => {
    const { host } = await run();

    assert.ok(
      host.commands.includes(`network create ${topology.network} --subnet=${topology.cidr}`),
    );
  });

  it("swaps in the only order that keeps a container answering", async () => {
    const { host } = await run({ existing: [back.container] });
    // Only commands where the backend is the subject, not an --add-host mention
    const steps = host.commands.filter(
      (command) =>
        command === `network connect --ip ${back.retiredAddress} ${topology.network} ${back.container}` ||
        command === `container rename ${back.container} ${back.retired}` ||
        command === `container start ${back.container}` ||
        command.startsWith(`container create --name ${back.container} `),
    );

    assert.deepEqual(steps, [
      // The old container moves aside without stopping, still serving
      `network connect --ip ${back.retiredAddress} ${topology.network} ${back.container}`,
      `container rename ${back.container} ${back.retired}`,
      // Only then do the name and the live address belong to the new one
      `container create --name ${back.container} --hostname ${back.container} -v ${back.volumes[0]!.volume}:/app/logs --network ${topology.network} --add-host ${front.container}:${front.currentAddress} --add-host ${front.retired}:${front.retiredAddress} --add-host redis:${topology.services[0]!.address} --env-file /tmp/redkite/apps/backend/env -e PM2_HOME=/app/logs/pm2 --ip ${back.currentAddress} --restart unless-stopped ${back.container}`,
      `container start ${back.container}`,
    ]);
  });

  it("migrates before anything is retired", async () => {
    const { host } = await run({ existing: [back.container] });

    const migrated = host.commands.findIndex((c) => c.includes("yarn db:migrate"));
    const firstRetire = host.commands.findIndex((c) => c.startsWith("container rename"));

    assert.ok(migrated >= 0, "the step before the swap ran");
    assert.ok(migrated < firstRetire, "and it ran while the old containers still served");
  });

  // Runs on the deploy host, so it reaches whatever that machine reaches
  it("runs the migration in the builder image, on the host's own network", async () => {
    const { host } = await run({ existing: [back.container] });
    const migration = host.commands.find((c) => c.includes("yarn db:migrate"))!;

    assert.match(migration, /^run --rm --network host --env-file \S+ --workdir \/app /);
    assert.match(migration, new RegExp(`${back.container}-builder:`));
  });

  // Nothing from the vault is in the image, so an unhanded migration has no url
  it("hands the migration the environment the image no longer carries", async () => {
    const { host } = await run({ existing: [back.container] });
    const migration = host.commands.find((c) => c.includes("yarn db:migrate"))!;

    assert.match(migration, /--env-file \/tmp\/redkite\/apps\/backend\/env/);

    const written = host.files.get("apps/backend/env");
    assert.equal(written, "DATABASE_URL=postgres://user:pw@db.internal:5432/app\n");
  });

  // A database of this deployment is on its network, unreachable from the host
  it("puts a migration on the deployment network when it is asked to", async () => {
    const onNetwork: Deployment = {
      ...config,
      steps: [
        migrate({ app: "backend", command: "yarn db:migrate", network: "deployment" }),
      ],
    };

    const host = fakeHost();
    host.respond(front.container, HEALTHY[front.container]!);
    host.respond(back.container, HEALTHY[back.container]!);

    await deploy({
      config: onNetwork,
      environment: "staging",
      host: host.host,
      secrets,
      health: { sleep: async () => {} },
    });

    const migration = host.commands.find((command) => command.includes("yarn db:migrate"))!;

    assert.match(migration, new RegExp(`^run --rm --network ${topology.network} `));
    assert.ok(migration.includes(`--add-host redis:${topology.services[0]!.address}`));
    assert.ok(!migration.includes("--network host"));
  });

  // Refused before anything is built, since the proxy would be unreachable
  it("refuses to deploy an environment that publishes nothing", async () => {
    const unpublished: Deployment = {
      ...config,
      environment: {
        branch: "pull-request",
        subnet: "172.254.0",
        host: { bastion: "deploy@staging.acme.example" },
      },
    };

    const host = await refuses(unpublished, /names no publicPort/);
    assert.deepEqual(host.commands, [], "and the host is untouched");
  });

  // It replaces the deployment's there, which only the command can show
  it("runs the environment's migration in place of the deployment's", async () => {
    const environments = config.environments ?? {};
    const host = fakeHost({ existing: [back.container] });
    for (const [container, body] of Object.entries(HEALTHY)) host.respond(container, body);

    const own = migrate({ app: "backend", command: "yarn db:migrate:staging" });

    await deploy({
      config: {
        ...config,
        environments: { ...environments, staging: { ...environments["staging"]!, steps: [own] } },
      },
      environment: "staging",
      host: host.host,
      secrets,
      health: { sleep: async () => {} },
    });

    const migrations = host.commands.filter((c) => c.includes("yarn db:migrate"));

    assert.equal(migrations.length, 1, "one migration, not the shared one as well");
    assert.match(migrations[0]!, /yarn db:migrate:staging$/);
  });

  // The env file is what the process reads, so this is where a wrong item shows
  it("hands the container the environment's own item, and never another's", async () => {
    const environments = config.environments ?? {};
    const host = fakeHost({ existing: [back.container] });
    for (const [container, body] of Object.entries(HEALTHY)) host.respond(container, body);

    const read = async (id: string) => {
      if (id === "staging-only") return "FROM=staging\n";
      if (id === "production-only") return "FROM=production\n";
      return "DATABASE_URL=postgres://user:pw@db.internal:5432/app\n";
    };

    await deploy({
      config: {
        ...config,
        environments: {
          ...environments,
          staging: { ...environments["staging"]!, secrets: { backend: bitwarden.item("staging-only") } },
          production: { ...environments["production"]!, secrets: { backend: bitwarden.item("production-only") } },
        },
      },
      environment: "staging",
      host: host.host,
      secrets: { bitwarden: { read } },
      health: { sleep: async () => {} },
    });

    const written = host.files.get("apps/backend/env") ?? "";

    assert.match(written, /^FROM=staging$/m);
    assert.doesNotMatch(written, /production/);
  });

  // Every app keeps one, so a step can be hung anywhere without agreement
  it("keeps a builder for every app", async () => {
    const { host } = await run();
    const built = host.commands.filter((command: string) =>
      command.includes("--target builder"),
    );

    assert.deepEqual(
      built.map((command) => command.match(/-t (\S+-builder):/)?.[1]).sort(),
      [`${back.container}-builder`, `${front.container}-builder`].sort(),
    );
  });

  it("refuses a migration for an app nothing declares", async () => {
    const missing: Deployment = {
      ...config,
      steps: [migrate({ app: "ghost", command: "yarn db:migrate" })],
    };

    await refuses(missing, /ghost names no app/);
  });

  // A first deploy has nothing behind it, and reverting used to fail on that
  it("reverts a first deploy that never came up, without a container to put back", async () => {
    const { result, host } = await run({
      bodies: { ...HEALTHY, [back.container]: '{"status":"down"}' },
    });

    assert.equal(result.ok, false);
    assert.deepEqual(result.reverted.sort(), [back.container, front.container].sort());

    // Parked under its own name, and not reached for again once the name moved
    assert.ok(host.commands.includes(`container rename ${back.container} ${back.failed}`));

    const started = host.commands.filter((c) => c === `container start ${back.container}`);
    assert.equal(started.length, 1);
  });

  it("reverts every app when one of them is unhealthy", async () => {
    const { result, host } = await run({
      existing: [front.container, back.container],
      bodies: { ...HEALTHY, [back.container]: '{"status":"up","redis":"down","database":"up"}' },
    });

    assert.equal(result.ok, false);
    assert.deepEqual(result.released, []);
    assert.deepEqual(result.reverted.sort(), [back.container, front.container].sort());

    // The healthy app goes back too: a half-swapped deployment is unreasonable
    for (const app of [front, back]) {
      assert.ok(host.commands.includes(`container rename ${app.container} ${app.failed}`));
      assert.ok(host.commands.includes(`container rename ${app.retired} ${app.container}`));
      assert.ok(
        host.commands.includes(
          `network connect --ip ${app.currentAddress} ${topology.network} ${app.retired}`,
        ),
      );
      assert.ok(host.commands.includes(`container start ${app.container}`));
    }
  });

  it("removes the retired container after success", async () => {
    const { host } = await run({ existing: [back.container] });

    assert.ok(host.commands.includes(`container rm ${back.retired}`));
  });

  it("does not try to remove a failed container that never existed", async () => {
    const { host } = await run({ existing: [back.container] });

    // Cleanup checks before removing, so a first deploy reports no phantom errors
    assert.ok(!host.commands.includes(`container rm ${back.failed}`));
  });

  it("leaves nothing to clean up when it reverted", async () => {
    const { host } = await run({
      existing: [front.container, back.container],
      bodies: { ...HEALTHY, [front.container]: '{"status":"starting"}' },
    });

    const removedLive = host.commands.filter(
      (command) => command === `container rm ${front.retired}`,
    );

    // The retired container is now the live one
    assert.equal(removedLive.length, 0);
  });

  it("brings up services once and reuses them on the next deploy", async () => {
    const redis = topology.services.find((service) => service.name === "redis")!;
    const first = await run();

    assert.ok(first.host.commands.some((c) => c.includes(`--name ${redis.container}`)));

    const second = await run({ existing: [redis.container], specs: fingerprints() });
    const created = second.host.commands.filter((c) =>
      c.includes(`--name ${redis.container}`),
    );

    assert.deepEqual(created, []);
  });

  // Adopted for being the one described, not for having the right name
  it("recreates a service that was created from something else", async () => {
    const proxy = topology.router;
    const stale = { ...fingerprints(), [proxy.container]: "0000000000000000" };

    const { host } = await run({ existing: [proxy.container], specs: stale });

    assert.ok(host.commands.includes(`container stop ${proxy.container}`));
    assert.ok(host.commands.includes(`container rm ${proxy.container}`));
    assert.ok(host.commands.some((c) => c.includes(`--name ${proxy.container}`)));
  });

  // One redkite cannot place is rebuilt once rather than trusted
  it("recreates a service it does not recognise", async () => {
    const redis = topology.services.find((service) => service.name === "redis")!;
    const { host } = await run({ existing: [redis.container] });

    assert.ok(host.commands.some((c) => c.includes(`--name ${redis.container}`)));
  });

  // Changing what nginx publishes has to reach the container
  it("recreates the proxy when the published port changes", async () => {
    const moved = {
      ...config,
      environments: {
        ...config.environments,
        staging: { ...config.environments.staging, publicPort: 4100 },
      },
    };

    const before = fingerprints()[topology.router.container]!;
    const after = fingerprintOf(
      plannedServices(moved, topologyFor(moved, "staging"))[0]!,
      topologyFor(moved, "staging"),
    );

    assert.notEqual(before, after);
  });

  // Derived from the app list, so routes without a proxy cannot be written
  it("publishes only the derived proxy, with every host it must resolve", async () => {
    const { host } = await run();
    const creates = host.commands.filter((c) => c.startsWith("container create"));
    const published = creates.filter((c) => c.includes("-p "));

    assert.equal(published.length, 1);
    assert.ok(published[0]!.includes(`--name ${topology.router.container}`));
    assert.match(published[0]!, new RegExp(`-p ${topology.publicPort}:3000`));

    for (const [name, ip] of Object.entries(topology.extraHosts)) {
      assert.match(published[0]!, new RegExp(`--add-host ${name}:${ip}`));
    }
  });

  // Docker publishes on every address unless told one, past any firewall ufw keeps
  it("binds the proxy to the address the environment names, bracketing IPv6", async () => {
    const created = async (publicAddress: string) => {
      const bound = {
        ...config,
        environments: {
          ...config.environments,
          staging: { ...config.environments.staging, publicAddress },
        },
      };

      const host = fakeHost();
      for (const [container, body] of Object.entries(HEALTHY)) host.respond(container, body);

      await deploy({
        config: bound,
        environment: "staging",
        host: host.host,
        secrets,
        health: { sleep: async () => {} },
      });

      return host.commands.find((c) => c.startsWith(`container create --name ${topology.router.container} `));
    };

    assert.match((await created("127.0.0.1"))!, new RegExp(`-p 127\\.0\\.0\\.1:${topology.publicPort}:3000`));
    assert.match((await created("::1"))!, new RegExp(`-p \\[::1\\]:${topology.publicPort}:3000`));
  });

  it("creates the apps alone with the dns servers the environment names", async () => {
    const asking = {
      ...config,
      environments: {
        ...config.environments,
        staging: { ...config.environments.staging, dns: ["8.8.8.8", "8.8.4.4"] },
      },
    };

    const host = fakeHost();
    for (const [container, body] of Object.entries(HEALTHY)) host.respond(container, body);

    await deploy({
      config: asking,
      environment: "staging",
      host: host.host,
      secrets,
      health: { sleep: async () => {} },
    });

    const created = host.commands.filter((command) => command.startsWith("container create"));
    const resolving = created.filter((command) => command.includes("--dns 8.8.8.8 --dns 8.8.4.4"));

    assert.ok(created.length > resolving.length);
    assert.equal(resolving.length, topology.apps.length);
    for (const app of topology.apps) {
      assert.ok(resolving.some((command) => command.includes(`--name ${app.container} `)));
    }
  });

  it("recreates the proxy when the address it is published on changes", () => {
    const bound = {
      ...config,
      environments: {
        ...config.environments,
        staging: { ...config.environments.staging, publicAddress: "127.0.0.1" },
      },
    };

    const before = fingerprints()[topology.router.container]!;
    const after = fingerprintOf(
      plannedServices(bound, topologyFor(bound, "staging"))[0]!,
      topologyFor(bound, "staging"),
    );

    assert.notEqual(before, after);
  });

  it("gives a service the volume its image would otherwise leave anonymous", async () => {
    const redis = topology.services.find((service) => service.name === "redis")!;
    const { host } = await run();
    const create = host.commands.find((c) => c.includes(`--name ${redis.container}`))!;

    assert.equal(redis.volumes.length, 1);
    assert.match(create, new RegExp(`-v ${redis.container}-data:/data`));
  });

  it("never lets an app resolve its own name to the live address", async () => {
    const { host } = await run();
    const create = host.commands.find((c) => c.includes(`--name ${back.container} `))!;

    assert.doesNotMatch(create, new RegExp(`--add-host ${back.container}:`));
    assert.doesNotMatch(create, new RegExp(`--add-host ${back.retired}:`));
    // But it must still reach the other app and the services
    assert.match(create, new RegExp(`--add-host ${front.container}:`));
    assert.match(create, new RegExp("--add-host redis:"));
  });
});

// The config carries a pointer and the deploy resolves it
describe("a service with secrets", () => {
  const withPostgres: Deployment = {
    ...config,
    services: [...config.services, postgres({ secrets: bitwarden.item("pg"), environment: { POSTGRES_DB: "acme" } })],
  };

  async function run() {
    const host = fakeHost();

    for (const [container, body] of Object.entries(HEALTHY)) host.respond(container, body);

    await deploy({
      config: withPostgres,
      environment: "staging",
      host: host.host,
      secrets: { bitwarden: { read: async () => "POSTGRES_PASSWORD=hunter2\n" } },
      health: { sleep: async () => {} },
    });

    return host;
  }

  it("hands the credentials over as a file rather than an argument", async () => {
    const host = await run();
    const create = host.commands.find((c) => c.includes("--name acme-staging-postgres"))!;

    assert.match(create, /--env-file \/tmp\/redkite\/services\/acme-staging-postgres\/env/);
    assert.doesNotMatch(create, /hunter2/);
    assert.equal(
      host.files.get("services/acme-staging-postgres/env"),
      "POSTGRES_PASSWORD=hunter2\n",
    );
  });

  it("passes the settings that are not credentials as plain variables", async () => {
    const host = await run();
    const create = host.commands.find((c) => c.includes("--name acme-staging-postgres"))!;

    assert.match(create, /-e POSTGRES_DB=acme/);
  });

  it("names the volume the image would otherwise leave anonymous", async () => {
    const host = await run();
    const create = host.commands.find((c) => c.includes("--name acme-staging-postgres"))!;

    assert.match(create, /-v acme-staging-postgres-data:\/var\/lib\/postgresql\/data/);
  });
});

// In order, so a test can say what the person watching would have seen
function recorded() {
  const events: string[] = [];
  // Which step each was opened inside
  const parents = new Map<string, string | undefined>();

  const say = (event: string) => {
    events.push(event);
  };

  const open = (label: string, parent?: string): Task => {
    say(`step ${label}`);
    parents.set(label, parent);

    return {
      detail: (message: string) => say(`${label} · ${message}`),
      line: (message: string) => say(`${label} | ${message}`),
      done: (message?: string) => say(`${label} done ${message ?? ""}`),
      fail: (message: string) => say(`${label} failed ${message}`),
      step: (child: string) => open(child, label),
    };
  };

  const log = Object.assign((message: string) => say(`info ${message}`), {
    warn: (message: string) => say(`warn ${message}`),
    fail: (message: string) => say(`fail ${message}`),
    done: (message: string) => say(`done ${message}`),
    step: (label: string) => open(label),
  }) satisfies Log;

  return { log, events, parents };
}

// Folded into the build it scrolled past without saying what it fetched
describe("cloning each app", () => {
  async function deployWith(options: { config?: Deployment; refuse?: string } = {}) {
    const host = fakeHost({ existing: [back.container] });
    for (const [container, body] of Object.entries(HEALTHY)) host.respond(container, body);
    if (options.refuse) host.refuse(options.refuse);

    const { log, events, parents } = recorded();

    try {
      await deploy({
        config: options.config ?? config,
        environment: "staging",
        host: host.host,
        secrets,
        log,
        health: { sleep: async () => {} },
      });

      return { events, parents, host, error: undefined };
    } catch (error) {
      return { events, parents, host, error };
    }
  }

  const withBackend = (change: (app: Deployment["apps"][number]) => Deployment["apps"][number]) => ({
    ...config,
    apps: config.apps.map((app) => (app.name === "backend" ? change(app) : app)),
  });

  it("clones each app as a step of its own, before building it", async () => {
    const { events } = await deployWith();

    for (const name of ["frontend", "backend"]) {
      const cloning = events.indexOf(`step Cloning ${name}`);
      const building = events.indexOf(`step Building ${name}`);

      assert.ok(cloning >= 0, `a step for cloning ${name}`);
      assert.ok(cloning < building, `and it comes before ${name} builds`);
    }
  });

  it("clones and builds inside the build step, where the view draws them", async () => {
    const { parents } = await deployWith();

    for (const name of ["frontend", "backend"]) {
      assert.equal(parents.get(`Cloning ${name}`), "build");
      assert.equal(parents.get(`Building ${name}`), "build");
    }
  });

  it("says which repository and which branch it is cloning, as it starts", async () => {
    const { events } = await deployWith();

    assert.ok(
      events.includes("Cloning backend · acme/backend staging"),
      events.filter((event) => event.startsWith("Cloning backend")).join("\n"),
    );
  });

  it("ends the step with the commit it landed on", async () => {
    const { events } = await deployWith();

    assert.ok(
      events.includes("Cloning backend done acme/backend staging -> abc1234"),
    );
  });

  it("names a pinned tag rather than the environment's branch", async () => {
    const { events } = await deployWith({ config: withBackend((app) => ({ ...app, tag: "v1.2.3" })) });

    assert.ok(events.includes("Cloning backend · acme/backend tag v1.2.3"));
  });

  it("fails the clone, not the build, when the repository cannot be fetched", async () => {
    const { events, error } = await deployWith({
      refuse: "clone --mirror 'git@github.com:acme/backend.git'",
    });

    assert.ok(error, "the run stops");
    assert.ok(
      events.includes("Cloning backend failed backend could not clone acme/backend staging"),
    );
    assert.ok(!events.includes("step Building backend"), "and never starts building it");
  });

  it("clones once, and the build does not fetch it again", async () => {
    const { host } = await deployWith();
    const mirrors = host.commands.filter((command) => command.includes("clone --mirror 'git@github.com:acme/backend.git'"));

    assert.equal(mirrors.length, 1);
  });

  it("reads a directory without a clone step, since nothing is cloned", async () => {
    const { events } = await deployWith({
      config: withBackend((app) => ({ ...app, repo: undefined, path: "/srv/backend" })),
    });

    assert.ok(!events.includes("step Cloning backend"));
    assert.ok(events.includes("step Building backend"));
  });
});

// What it printed on the way down is the reason, and nothing else kept it
describe("when a health check fails", () => {
  const BACK_LOGS = [
    "2026-09-14T10:00:01.000Z Listening on 3001",
    "2026-09-14T10:00:02.000Z TypeError: Cannot read properties of undefined (reading 'url')",
  ].join("\n");

  async function failing(options: { bodies?: Record<string, string>; refuse?: string } = {}) {
    const host = fakeHost({ existing: [back.container] });
    const bodies = options.bodies ?? { ...HEALTHY, [back.container]: '{"status":"down"}' };

    for (const [container, body] of Object.entries(bodies)) host.respond(container, body);
    host.logs(back.container, BACK_LOGS);
    host.logs(front.container, "2026-09-14T10:00:01.000Z ready on 3000");
    if (options.refuse) host.refuse(options.refuse);

    const { log, events, parents } = recorded();

    const result = await deploy({
      config,
      environment: "staging",
      host: host.host,
      secrets,
      log,
      health: { sleep: async () => {} },
    });

    return { result, events, parents, host };
  }

  it("checks each app on a step of its own, not beside the swap", async () => {
    const { events } = await failing();

    assert.ok(events.includes("step Health check of backend"));
    assert.ok(events.includes("step Health check of frontend"));
    assert.ok(events.includes(`Health check of backend failed ${back.container} unhealthy after 10 attempts`));
    assert.ok(events.includes(`Health check of frontend done ${front.container} healthy after 1 attempt`));

    assert.ok(
      !events.some((event) => /^(done|warn|fail) /.test(event) && /healthy after|not healthy yet/.test(event)),
      "nothing about a single check is said outside its step",
    );
  });

  it("checks health and writes the logs inside the swap step", async () => {
    const { parents } = await failing();

    assert.equal(parents.get("Health check of backend"), "swap");
    assert.equal(parents.get("Logs of backend"), "swap");
  });

  it("writes out what every new container printed", async () => {
    const { events } = await failing();

    assert.ok(events.includes(`Logs of backend | ${BACK_LOGS.split("\n")[1]}`));
    assert.ok(events.includes("Logs of frontend | 2026-09-14T10:00:01.000Z ready on 3000"));
  });

  it("reads them before the revert gives the live name back to the old release", async () => {
    const { host } = await failing();

    const read = host.commands.findIndex((c) => c.startsWith("container logs") && c.includes(back.container));
    const renamed = host.commands.findIndex((c) => c === `container rename ${back.container} ${back.failed}`);

    assert.ok(read >= 0, "the logs were read");
    assert.ok(renamed >= 0, "and the revert renamed it away");
    assert.ok(read < renamed, "first");
  });

  it("marks the container that failed its check, and only that one", async () => {
    const { events } = await failing();

    assert.ok(
      events.includes(`Logs of backend failed 2 lines from ${back.container}, which failed its health check`),
    );
    assert.ok(events.includes(`Logs of frontend done 1 lines from ${front.container}`));
  });

  it("asks for the last 200 lines of both streams, stamped", async () => {
    const { host } = await failing();

    assert.ok(
      host.commands.includes(`container logs --tail 200 --timestamps ${back.container} 2>&1`),
    );
  });

  it("reads nothing when every check passes", async () => {
    const { host, events } = await failing({ bodies: HEALTHY });

    assert.ok(!host.commands.some((c) => c.startsWith("container logs")));
    assert.ok(!events.some((event) => event.startsWith("step Logs of")));
  });

  it("still reverts when the logs cannot be read", async () => {
    const { result, events } = await failing({ refuse: "container logs" });

    assert.equal(result.ok, false);
    assert.deepEqual(result.reverted.sort(), [back.container, front.container].sort());
    assert.ok(events.some((event) => event.startsWith(`Logs of backend failed could not read the logs of ${back.container}`)));
  });
});

// Each app is reached on a host port, which one container holds at a time
describe("a deployment with no proxy", () => {
  const router = topology.router.container;

  const proxyless = {
    ...config,
    proxy: false,
    apps: config.apps.map((app) => ({ ...app, route: undefined })),
    environments: { staging: { branch: "staging", subnet: "172.255.0", ports: { backend: 3001 } } },
  } satisfies Deployment;

  async function deployed(options: { existing?: string[]; bodies?: Record<string, string> } = {}) {
    const host = fakeHost({ existing: options.existing ?? [back.container, front.container] });
    for (const [container, body] of Object.entries(options.bodies ?? HEALTHY)) host.respond(container, body);

    const result = await deploy({
      config: proxyless,
      environment: "staging",
      host: host.host,
      secrets,
      health: { sleep: async () => {} },
    });

    return { result, commands: host.commands };
  }

  const at = (commands: string[], exact: string) => commands.findIndex((command) => command === exact);

  it("publishes the app's port on its container, and needs no publicPort", async () => {
    const { result, commands } = await deployed();
    const created = commands.find((command) => command.startsWith(`container create --name ${back.container} `));

    assert.equal(result.ok, true);
    assert.ok(created?.includes("-p 3001:3001"), created);
  });

  it("binds an app's published port to the address the environment names", async () => {
    const host = fakeHost({ existing: [back.container, front.container] });
    for (const [container, body] of Object.entries(HEALTHY)) host.respond(container, body);

    await deploy({
      config: {
        ...proxyless,
        environments: { staging: { ...proxyless.environments.staging, publicAddress: "127.0.0.1" } },
      },
      environment: "staging",
      host: host.host,
      secrets,
      health: { sleep: async () => {} },
    });

    const created = host.commands.find((command) => command.startsWith(`container create --name ${back.container} `));
    assert.ok(created?.includes("-p 127.0.0.1:3001:3001"), created);
  });

  it("publishes nothing for an app the environment gives no port", async () => {
    const { commands } = await deployed();
    const created = commands.find((command) => command.startsWith(`container create --name ${front.container} `));

    assert.ok(created && !created.includes(" -p "), created);
  });

  it("brings up no proxy", async () => {
    const { commands } = await deployed();
    assert.ok(!commands.some((command) => command.startsWith(`container create --name ${router}`)));
  });

  // Nothing holds the port meanwhile, so the old one lets go first
  it("stops a published app's old container before starting the new one", async () => {
    const { commands } = await deployed();

    const stopped = at(commands, `container stop ${back.retired}`);
    const started = at(commands, `container start ${back.container}`);

    assert.ok(stopped >= 0 && started >= 0);
    assert.ok(stopped < started);
  });

  it("leaves an unpublished app's old container serving until the new one is up", async () => {
    const { commands } = await deployed();

    const started = at(commands, `container start ${front.container}`);
    const stopped = at(commands, `container stop ${front.retired}`);

    assert.ok(started >= 0);
    assert.ok(stopped === -1 || stopped > started, "stopped only by the cleanup after");
  });

  it("puts the old container back, port and all, when the new one is unhealthy", async () => {
    const { result, commands } = await deployed({
      bodies: { ...HEALTHY, [back.container]: '{"status":"down"}' },
    });

    assert.equal(result.ok, false);
    assert.ok(at(commands, `container rename ${back.retired} ${back.container}`) >= 0);
    assert.ok(
      at(commands, `container rename ${back.retired} ${back.container}`) <
        commands.lastIndexOf(`container start ${back.container}`),
      "and started again after it has its name back",
    );
  });

  // An earlier proxy would keep holding the public port
  it("removes a proxy an earlier deploy left behind", async () => {
    const { commands } = await deployed({ existing: [back.container, front.container, router] });

    assert.ok(commands.includes(`container stop ${router}`));
    assert.ok(commands.some((command) => command.startsWith("container rm") && command.includes(router)));
  });
});

import { assertSteps, type AnyStep } from "./pipeline.js";
import type { SecretStore } from "./secrets/refs.js";
import type { Deployment } from "./types.js";

export type OpenContext = {
  detail: (message: string) => void;
};

// Opened once, and only when a ref names the provider it answers for
export type OpenStore = (context: OpenContext) => Promise<SecretStore>;

export type Plugin = {
  name: string;
  // Run in the order the deployment lists the plugins, above its own steps
  steps?: AnyStep[];
  // Provider tag to how that store is opened
  stores?: Record<string, OpenStore>;
  // Shell commands run at the end of an app's build, by app name, for what has
  // to be in the image itself rather than done to it afterwards
  builds?: Record<string, string[]>;
};

// Checks the claimed points here, so a typo fails in the plugin, not the config
export function definePlugin<const T extends Plugin>(plugin: T): T {
  assertSteps(plugin.steps ?? []);
  return plugin;
}

export function pluginSteps(plugins: Plugin[] = []): AnyStep[] {
  return plugins.flatMap((plugin) => plugin.steps ?? []);
}

export function storeFor(plugins: Plugin[] = [], provider: string) {
  const claiming = plugins.filter((plugin) => plugin.stores?.[provider]);

  if (claiming.length > 1) {
    const names = claiming.map((plugin) => plugin.name).join(" and ");
    throw new Error(`${names} both resolve ${provider} secrets, and only one can`);
  }

  return claiming[0]?.stores?.[provider];
}

// The app's own steps first, so what a plugin adds works on the finished output
export function withPluginBuilds(config: Deployment): Deployment {
  const plugins = config.plugins ?? [];
  const names = new Set(config.apps.map((app) => app.name));

  for (const plugin of plugins) {
    const unknown = Object.keys(plugin.builds ?? {}).filter((name) => !names.has(name));
    if (unknown.length === 0) continue;

    throw new Error(`${plugin.name} adds to the build of ${unknown.join(", ")}, which is no app here`);
  }

  const apps = config.apps.map((app) => {
    const added = plugins.flatMap((plugin) => plugin.builds?.[app.name] ?? []);
    if (added.length === 0) return app;

    return { ...app, build: { ...app.build, steps: [...app.build.steps, ...added] } };
  });

  return { ...config, apps };
}

import { envFlags } from "../environment.js";
import { appRoot } from "../layout.js";
import type { Plan, Step } from "../pipeline.js";
import { definePlugin, type Plugin } from "../plugin.js";
import { quote } from "../shell.js";
import { builderOf } from "../steps.js";

// Source maps for Sentry. Debug ids are written into the bundle as the build's
// last step, so the image that ships carries them, and the maps go up after.

// Installed into the builder image, so the upload finds it there without a download
const CLI = "@sentry/cli@3.8.2";

export type SentryApp = {
  // Where the build leaves its bundle and maps, relative to the app's root
  output: string;
  // Read from SENTRY_PROJECT in the app's secrets when left out
  project?: string;
};

export type SentryOptions = {
  // Read from SENTRY_ORG in the app's secrets when left out
  org?: string;
  apps: Record<string, SentryApp>;
  // Stops the deploy when an upload fails. Off by default: Sentry being down
  // is no reason to hold a release
  required?: boolean;
};

export function sentry(options: SentryOptions): Plugin {
  const apps = Object.entries(options.apps);
  if (apps.length === 0) throw new Error("sentry names no app to upload source maps for");

  return definePlugin({
    name: "sentry",
    builds: Object.fromEntries(apps.map(([name, app]) => [name, injectSteps(app)])),
    steps: apps.map(([name, app]) => uploadStep(name, app, options)),
  });
}

function injectSteps(app: SentryApp) {
  return [
    `npm install --global --no-fund --no-audit ${CLI}`,
    `sentry-cli sourcemaps inject ${quote(app.output)}`,
  ];
}

// Every deploy uploads, a cached build included: a release whose first upload
// failed would otherwise never get its maps
function uploadStep(
  name: string,
  app: SentryApp,
  options: SentryOptions,
): Step<`build:after:${string}`> {
  return {
    point: `build:after:sentry-${name}`,
    check: (plan) => assertApp(plan, name),

    run: async (input, context) => {
      // A verify run builds the same images and releases none of them
      if (context.run !== "deploy") return input;

      const image = builderOf(input, name);
      const built = input.apps.find((item) => item.name === name);
      const spec = context.config.apps.find((item) => item.name === name);

      context.task.detail(`${name}: uploading source maps`);

      const command = [
        "run --rm",
        ...(spec ? await envFlags(spec, context) : []),
        `--workdir ${appRoot(spec?.dir)}`,
        image,
        "sentry-cli sourcemaps upload",
        ...(built ? [`--release ${quote(built.release)}`] : []),
        ...(options.org ? [`--org ${quote(options.org)}`] : []),
        ...(app.project ? [`--project ${quote(app.project)}`] : []),
        quote(app.output),
      ];

      try {
        await context.docker.runOrThrow(command.join(" "), `${name} source maps were not uploaded`);
      } catch (error) {
        if (options.required) throw error;
        context.log.warn(error instanceof Error ? error.message : String(error));
      }

      return input;
    },
  };
}

// Checked before the run starts, so a typo fails without the host touched
function assertApp(plan: Plan, name: string) {
  if (plan.config.apps.some((item) => item.name === name)) return;
  throw new Error(`sentry uploads source maps for ${name}, which is no app in this deployment`);
}

// Adapted from pingdotgg/t3code packages/source-control-cursor-origin/src/server/driver.ts@962ed9cb (MIT). See NOTICE.
/**
 * The Cursor Origin driver: repository operations, discovery, and pull requests through Origin's
 * REST API, signed in with the `origin` CLI's session.
 *
 * @module source-control-cursor-origin/server/driver
 */
import {
  defineSourceControlDriver,
  withOwnServices,
} from "@openseek-gui/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";

import * as OriginCli from "./OriginCli.ts";
import * as OriginPullRequestProvider from "./OriginPullRequestProvider.ts";
import * as OriginSourceControlProvider from "./OriginSourceControlProvider.ts";

const makeInstance = Effect.all({
  sourceControl: OriginSourceControlProvider.make,
  discovery: OriginSourceControlProvider.makeDiscovery,
  pullRequests: OriginPullRequestProvider.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, OriginCli.layer),
});

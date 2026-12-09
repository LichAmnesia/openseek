// Adapted from pingdotgg/t3code packages/secret-provider-definitions/src/registry.ts@962ed9cb (MIT). See NOTICE.
import { makeSecretProviderDefinitionRegistry } from "@openseek-gui/secret-provider-core/shared/definition";
import * as OnePassword from "@openseek-gui/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);

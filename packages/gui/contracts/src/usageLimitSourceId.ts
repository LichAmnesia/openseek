// Adapted from pingdotgg/t3code packages/contracts/src/usageLimitSourceId.ts@962ed9cb (MIT). See NOTICE.
import * as Schema from "effect/Schema";

// Separate module avoids an import cycle between settings and usage-limit contracts.
export const UsageLimitSourceId = Schema.String.pipe(Schema.brand("UsageLimitSourceId"));
export type UsageLimitSourceId = typeof UsageLimitSourceId.Type;

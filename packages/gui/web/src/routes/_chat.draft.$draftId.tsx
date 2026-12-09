// Adapted from pingdotgg/t3code apps/web/src/routes/_chat.draft.$draftId.tsx@962ed9cb (MIT). See NOTICE.
import { createFileRoute } from "@tanstack/react-router";

// _chat owns ChatView; omitting component avoids fetching an empty code-split chunk on entry.
export const Route = createFileRoute("/_chat/draft/$draftId")({});

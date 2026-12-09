// Adapted from pingdotgg/t3code apps/web/src/components/T3AppIcon.tsx@962ed9cb (MIT). See NOTICE.
// The OpenSeek app icon shipped with the desktop bundle.
import appIconUrl from "../../../../gui-app/src-tauri/icons/128x128.png";

export function T3AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}

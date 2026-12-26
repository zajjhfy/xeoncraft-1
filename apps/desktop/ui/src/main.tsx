import { getCurrentWebview } from "@tauri-apps/api/webview";
import { createRoot } from "react-dom/client";
import { ServerScreen } from "./features/server";
import { Setup } from "./features/setup";
import { AppUpdater } from "./features/app-updater";
import { initAppearance } from "./features/appearance/appearance-store";
import { UpdateCenter } from "./features/update-controls";
import { ToastViewport } from "./components/ui/toast";
import "./features/appearance/fonts.css";
import "./style.css";

const textInputTypes = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

window.addEventListener("contextmenu", (event) => {
  const target = event.target;
  if (target instanceof HTMLElement && (
    target.isContentEditable ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && textInputTypes.has(target.type))
  )) return;

  const selection = window.getSelection();
  if (target instanceof Node && selection && !selection.isCollapsed && selection.toString()) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      const range = selection.getRangeAt(index);
      if (!range.intersectsNode(target)) continue;
      if (event.button !== 2 || Array.from(range.getClientRects()).some((rect) =>
        event.clientX >= rect.left && event.clientX <= rect.right &&
        event.clientY >= rect.top && event.clientY <= rect.bottom
      )) return;
    }
  }

  event.preventDefault();
});

initAppearance();

const root = document.getElementById("root");
if (!root) throw new Error("Missing UI root");
const webview = getCurrentWebview().label === "setup" ? "setup" : "main";
const updater = new AppUpdater(webview);
createRoot(root).render(<>
  {webview === "setup" ? <Setup updater={updater} /> : <ServerScreen updater={updater} />}
  <UpdateCenter updater={updater} />
  <ToastViewport />
</>);

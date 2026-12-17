import { getCurrentWebview } from "@tauri-apps/api/webview";
import { createRoot } from "react-dom/client";
import { ServerScreen } from "./features/server";
import { Setup } from "./features/setup";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing UI root");
createRoot(root).render(getCurrentWebview().label === "setup" ? <Setup /> : <ServerScreen />);

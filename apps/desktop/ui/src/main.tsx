import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { createRoot } from "react-dom/client";
import { ServerScreen } from "./features/server";
import { Setup } from "./features/setup";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing UI root");
createRoot(root).render(getCurrentWebviewWindow().label === "setup" ? <Setup /> : <ServerScreen />);

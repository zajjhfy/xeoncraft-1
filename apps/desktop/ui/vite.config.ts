import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

function changelog(): Plugin {
  const path = fileURLToPath(new URL("../../../CHANGELOG.md", import.meta.url));
  const id = "virtual:changelog";
  return {
    name: "xeoncraft-changelog",
    resolveId(source) {
      if (source === id) return "\0" + id;
    },
    load(source) {
      if (source !== "\0" + id) return;
      this.addWatchFile(path);
      return "export default " + JSON.stringify(readFileSync(path, "utf8"));
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), changelog()],
  clearScreen: false,
});

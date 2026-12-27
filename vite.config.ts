import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";

/**
 * Copies runtime data/ and PWA manifest/icons into dist/ so GitHub Pages
 * serves /ipo-tracker/data/ipos.json and /ipo-tracker/data/results.enc.json
 * seamlessly alongside the Vite bundle.
 */
function copyStaticAssetsPlugin() {
  return {
    name: "copy-static-assets",
    closeBundle() {
      const distDir = path.resolve(__dirname, "dist");
      const dataSrc = path.resolve(__dirname, "data");
      const dataDst = path.resolve(distDir, "data");
      if (fs.existsSync(dataSrc)) {
        fs.mkdirSync(dataDst, { recursive: true });
        for (const entry of fs.readdirSync(dataSrc)) {
          const srcPath = path.join(dataSrc, entry);
          if (fs.statSync(srcPath).isFile()) {
            fs.copyFileSync(srcPath, path.join(dataDst, entry));
          }
        }
      }
      for (const file of ["manifest.webmanifest", "icon-192.png", "icon-512.png", ".nojekyll"]) {
        const src = path.resolve(__dirname, file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(distDir, file));
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), copyStaticAssetsPlugin()],
  base: "/ipo-tracker/",
});

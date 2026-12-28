import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    target: "es2022",
    rollupOptions: {
      // one page now: the player block + the library together at /
      input: { main: "index.html", lab: "lab.html" },
    },
  },
});
